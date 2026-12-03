// Read-only: export full Gap DM with a user to JSONL + markdown. Usage: node export-dm.mjs <username> <outdir>
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const env = Object.fromEntries(readFileSync(join(here, '.env'), 'utf8').split(/\r?\n/).filter(l => l.includes('=') && !l.trim().startsWith('#')).map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]));
const { MM_URL, MM_TOKEN } = env;
const api = async p => { const r = await fetch(MM_URL + '/api/v4' + p, { headers: { Authorization: 'Bearer ' + MM_TOKEN } }); if (!r.ok) throw new Error(p + ' ' + r.status); return r.json(); };
const [, , uname, out] = process.argv;
const me = await api('/users/me');
const other = await api('/users/username/' + uname);
const ch = await api(`/users/${me.id}/channels/members`).catch(() => null);
const dmName = [me.id, other.id].sort().join('__');
const teams = await api('/users/me/teams');
const channel = await api(`/teams/${teams[0].id}/channels/name/${dmName}`).catch(async () => {
  const all = await api(`/users/me/channels`); return all.find(c => c.name === dmName);
});
let posts = [], page = 0;
for (;;) {
  const r = await api(`/channels/${channel.id}/posts?page=${page}&per_page=200`);
  const list = r.order.map(id => r.posts[id]);
  posts.push(...list); if (list.length < 200) break; page++;
}
const seen = new Set(); posts = posts.filter(p => !seen.has(p.id) && seen.add(p.id)).sort((a, b) => a.create_at - b.create_at);
const name = id => id === me.id ? 'محمدحسین' : id === other.id ? 'علی' : id;
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'chat.jsonl'), posts.map(p => JSON.stringify({ id: p.id, t: new Date(p.create_at).toISOString(), from: name(p.user_id), root: p.root_id || undefined, msg: p.message, files: (p.metadata?.files || []).map(f => f.name) })).join('\n'));
let md = '', day = '';
for (const p of posts) {
  const d = new Date(p.create_at + 3.5 * 3600e3).toISOString(); // Tehran time
  if (d.slice(0, 10) !== day) { day = d.slice(0, 10); md += `\n=== روز ${day} ===\n\n`; }
  const files = (p.metadata?.files || []).map(f => `[فایل: ${f.name}]`).join(' ');
  md += `**${d.slice(11, 16)} ${name(p.user_id)}**${p.root_id ? ' (پاسخ در رشته)' : ''}: ${p.message} ${files}\n\n`;
}
writeFileSync(join(out, 'chat.md'), md.trim() + '\n');
console.log(posts.length, 'posts', posts[0] && new Date(posts[0].create_at).toISOString(), '->', new Date(posts.at(-1).create_at).toISOString());
// split per day
mkdirSync(join(out, 'days'), { recursive: true });
for (const part of md.split(/\n=== روز /).filter(s => s.trim())) {
  const d = part.slice(0, 10); writeFileSync(join(out, 'days', d + '.md'), '=== روز ' + part.trim() + '\n');
}
