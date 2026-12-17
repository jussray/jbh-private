import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const restricted = /(^|\/)(vendor-docs|private-data|backups?)(\/|$)|(^|\/)(customers?|orders?|vendors?|suppliers?)([-_][^/]*)?\.(csv|jsonl?|xlsx?)$|\.(pem|key|p12|pfx|sqlite3?|db|zip|tar|gz)$/i;
const credentials = [
  /\b(?:sk_(?:live|test)|whsec|shpat|gh[pousr]|github_pat)_[A-Za-z0-9_-]{16,}\b/,
  /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/,
  /\b(?:postgres(?:ql)?|mysql):\/\/[^\s"'<>]+:[^\s"'<>]+@/i,
];
function recognizedImage(path, bytes) {
  if (/\.jpe?g$/i.test(path)) return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
  if (/\.png$/i.test(path)) return bytes.length >= 20 && Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([137,80,78,71,13,10,26,10])) && Buffer.from(bytes.subarray(bytes.length - 8, bytes.length - 4)).toString('ascii') === 'IEND';
  return false;
}
export function scanEntry(path, bytes, mode = '100644') {
  const findings = [];
  if (!['100644', '100755'].includes(mode)) findings.push('unsupported git entry');
  if (restricted.test(path) || (/(^|\/)\.env(?:\.|$)/i.test(path) && !/\.env\.(example|sample)$/i.test(path))) findings.push('restricted path');
  if (/\.(?:jpe?g|png)$/i.test(path)) {
    if (recognizedImage(path, bytes)) return findings;
    findings.push('invalid image encoding');
  }
  try {
    const content = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
    if (content.includes('\0')) findings.push('unsupported binary');
    if (credentials.some(pattern => pattern.test(content))) findings.push('credential-shaped content');
  } catch { findings.push('unsupported encoding'); }
  return findings;
}
export function scanHead({localDetails = false} = {}) {
  if (localDetails && (process.env.CI || process.env.GITHUB_ACTIONS)) throw new Error("Local details are disabled in CI");
  const entries = execFileSync('git', ['ls-tree','-r','-z','HEAD'], {encoding:'utf8',maxBuffer:64*1024*1024}).split('\0').filter(Boolean);
  if (!entries.length) throw new Error('No tracked entries');
  let findings = 0;
  const byReason = {};
  const details = [];
  for (const entry of entries) {
    const tab = entry.indexOf('\t');
    const [mode, type, oid] = entry.slice(0,tab).split(' ');
    const path = entry.slice(tab+1);
    const reasons = type !== 'blob' ? ['unsupported git entry'] : scanEntry(path,execFileSync('git',['cat-file','blob',oid],{maxBuffer:32*1024*1024}),mode);
    findings += reasons.length;
    for (const reason of reasons) byReason[reason] = (byReason[reason] || 0) + 1;
    if (localDetails && reasons.length) details.push({path,reasons});
  }
  console.log(JSON.stringify({scope:'HEAD tree only',entries:entries.length,findings,byReason,...(localDetails ? {details} : {})}));
  if (findings) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) scanHead({localDetails:process.argv.includes('--local-details')});

