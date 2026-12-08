// Prova del connettore OneDrive (src/onedrive.js) contro un finto OneDrive in memoria: npm test.
// Elenco con /delta a pagine, lettura con cache, scrittura con cartelle nuove, modifiche e cancellazioni da fuori.
const path = require('path');
const os = require('os');
const fs = require('fs');
const esbuild = require(path.join(os.homedir(), '.cache', 'lampada-web', 'node_modules', 'esbuild'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lampada-od-'));
fs.writeFileSync(path.join(tmp, 'stub.js'), 'const kv = new Map();\nexport const idbGet = async (k) => kv.get(k);\nexport const idbSet = async (k, v) => void kv.set(k, structuredClone(v));\n');
esbuild.build({
  entryPoints: [path.join(__dirname, '..', 'src', 'onedrive.js')], bundle: true, format: 'esm', outfile: path.join(tmp, 'bundle.mjs'), logLevel: 'warning',
  plugins: [{ name: 'stub', setup: (b) => b.onResolve({ filter: /vault\.js$/ }, () => ({ path: path.join(tmp, 'stub.js') })) }],
}).then(() => run(path.join(tmp, 'bundle.mjs'))).catch((e) => { console.error(e); process.exit(1); });

async function run(bundle) {
  const assert = require('assert');
  let seq = 0, ver = 0;
  const items = new Map(); // id -> {id,name,parentId,folder,data,mtime,ver,deleted}
  const ROOT = 'root';
  items.set(ROOT, { id: ROOT, name: 'Lampada', folder: true, ver: 0, mtime: 0 });
  const add = (parentId, name, data) => { const it = { id: `i${++seq}`, name, parentId, folder: data == null, data, ver: ++ver, mtime: Date.now() }; items.set(it.id, it); return it; };
  const pathItem = (path) => { let cur = items.get(ROOT); for (const s of path.split('/')) { cur = [...items.values()].find((x) => !x.deleted && x.parentId === cur.id && x.name === s); if (!cur) return null; } return cur; };
  const dto = (it) => it.deleted ? { id: it.id, deleted: {} } : { id: it.id, name: it.name, parentReference: { id: it.parentId }, ...(it.folder ? { folder: {} } : { file: {} }), size: it.data?.length || 0, lastModifiedDateTime: new Date(it.mtime).toISOString(), cTag: `c${it.ver}` };
  const obs = add(ROOT, '.obsidian'); const pl = add(obs.id, 'plugins'); const lp = add(pl.id, 'lampada'); add(lp.id, 'data.json', '{}');
  const nb = add(ROOT, 'Note Bibbia'); add(nb.id, 'a.md', '# A');
  for (let i = 0; i < 5; i++) add(nb.id, `n${i}.md`, `nota ${i}`);
  // Biblioteca a pacchetti (formato di Lampada): un pacchetto con un testo compresso e un'immagine così com'è.
  const squeeze = async (b, f) => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new CompressionStream(f))).arrayBuffer());
  const testo = new TextEncoder().encode('In principio era la Parola. '.repeat(40));
  const zTesto = await squeeze(testo, 'deflate-raw');
  const img = new Uint8Array([255, 216, 9, 9]);
  const packBytes = new Uint8Array([...zTesto, ...img]);
  const pk = add(ROOT, '.pacchetti');
  add(pk.id, 'markdown~nwt.bin', packBytes);
  const indice = { v: 1, packs: { 'markdown~nwt': { sig: 's', size: packBytes.length } }, files: {
    '.lampada/markdown/nwt/gen.md': ['markdown~nwt', 0, zTesto.length, testo.length, 5, 1],
    '.lampada/markdown/nwt/img.jpg': ['markdown~nwt', zTesto.length, img.length, img.length, 6, 0],
  } };
  add(pk.id, 'indice.json.gz', await squeeze(new TextEncoder().encode(JSON.stringify(indice)), 'gzip'));
  let downloads = 0;
  let ranges = 0;
  globalThis.localStorage = { m: { 'lampada-od-token': JSON.stringify({ a: 'x', r: 'y', e: Date.now() + 1e7 }), 'lampada-ms-client': 'id' }, getItem(k) { return this.m[k] ?? null; }, setItem(k, v) { this.m[k] = v; }, removeItem(k) { delete this.m[k]; } };
  globalThis.location = { protocol: 'https:', origin: 'https://x', pathname: '/', search: '' };
  globalThis.fetch = async (url, opt = {}) => {
    const u = new URL(url); const p = decodeURIComponent(u.pathname.replace('/v1.0', ''));
    if (u.host === 'dl.example') {
      const [a, b] = /bytes=(\d+)-(\d+)/.exec(opt.headers.Range).slice(1).map(Number);
      ranges++;
      return new Response(items.get(p.slice(1)).data.slice(a, b + 1), { status: 206 });
    }
    const ok = (j, s = 200) => new Response(JSON.stringify(j), { status: s });
    if (p === '/me/drive/special/approot') return ok({ id: ROOT });
    let m;
    if ((m = /^\/me\/drive\/items\/(\w+)\/delta$/.exec(p))) {
      const since = Number(u.searchParams.get('since') || -1);
      const page = Number(u.searchParams.get('page') || 0);
      const all = [...items.values()].filter((x) => x.ver > since).sort((a, b) => a.ver - b.ver);
      const chunk = all.slice(page * 4, page * 4 + 4).map(dto);
      if (page * 4 + 4 < all.length) return ok({ value: chunk, '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/drive/items/${ROOT}/delta?since=${since}&page=${page + 1}` });
      return ok({ value: chunk, '@odata.deltaLink': `https://graph.microsoft.com/v1.0/me/drive/items/${ROOT}/delta?since=${ver}` });
    }
    if ((m = /^\/me\/drive\/items\/([\w!]+)$/.exec(p)) && !opt.method) return ok({ id: m[1], '@microsoft.graph.downloadUrl': `https://dl.example/${m[1]}` });
    if ((m = /^\/me\/drive\/items\/(\w+)\/content$/.exec(p))) { downloads++; return new Response(items.get(m[1]).data); }
    if ((m = /^\/me\/drive\/items\/root:\/(.+):\/content$/.exec(p)) && opt.method === 'PUT') {
      const path = m[1]; let it = pathItem(path);
      const data = new TextDecoder().decode(opt.body);
      if (it) { it.data = data; it.ver = ++ver; it.mtime = Date.now(); } else it = add(pathItem(path.split('/').slice(0, -1).join('/')).id, path.split('/').pop(), data);
      return ok(dto(it), 201);
    }
    if ((m = /^\/me\/drive\/items\/(\w+)\/children$/.exec(p)) && opt.method === 'POST') { const b = JSON.parse(opt.body); return ok(dto(add(m[1], b.name)), 201); }
    if ((m = /^\/me\/drive\/items\/(\w+)$/.exec(p)) && opt.method === 'DELETE') { const it = items.get(m[1]); it.deleted = true; it.ver = ++ver; return new Response(null, { status: 204 }); }
    throw new Error(`non previsto ${opt.method || 'GET'} ${p}`);
  };
  const { onedriveFs } = await import(bundle);
  const fs = await onedriveFs();
  assert.equal(downloads, 1, 'all\'avvio si scarica solo l\'indice dei pacchetti');
  downloads = 0;
  assert.deepEqual((await fs.list('')).folders.sort(), ['.lampada', '.obsidian', '.pacchetti', 'Note Bibbia'], '.lampada c\'è anche se sta solo nei pacchetti');
  assert.equal((await fs.list('Note Bibbia')).files.length, 6);
  assert.equal((await fs.stat('.obsidian/plugins/lampada/data.json')).type, 'file');
  assert.equal(await fs.stat('manca.md'), null);
  assert.equal(new TextDecoder().decode(await fs.read('Note Bibbia/a.md')), '# A');
  await fs.read('Note Bibbia/a.md'); assert.equal(downloads, 1, 'seconda lettura dalla cache');
  await fs.write('Note Bibbia/JW Library/highlights.json', '{"marks":[]}'); // crea anche la cartella
  assert.equal(new TextDecoder().decode(await fs.read('Note Bibbia/JW Library/highlights.json')), '{"marks":[]}'); assert.equal(downloads, 1, 'appena scritto: niente download');
  assert.deepEqual(await fs.sync(), [], 'le proprie scritture non contano come cambiate fuori');
  // Modifica e cancellazione da un altro dispositivo
  const a = pathItem('Note Bibbia/a.md'); a.data = '# A2'; a.ver = ++ver;
  pathItem('Note Bibbia/n0.md').deleted = true; pathItem('Note Bibbia/n0.md') ; const n0=[...items.values()].find(x=>x.name==='n0.md'); n0.ver = ++ver;
  assert.deepEqual((await fs.sync()).sort(), ['Note Bibbia/a.md', 'Note Bibbia/n0.md']);
  assert.equal(new TextDecoder().decode(await fs.read('Note Bibbia/a.md')), '# A2');
  assert.equal(await fs.stat('Note Bibbia/n0.md'), null);
  await fs.remove('Note Bibbia/n1.md'); assert.equal(await fs.stat('Note Bibbia/n1.md'), null);
  // Pacchetti: elenco, dimensioni vere, lettura di un pezzo solo, poi dalla cache
  assert.deepEqual((await fs.list('.lampada/markdown/nwt')).files.sort(), ['gen.md', 'img.jpg']);
  assert.equal((await fs.stat('.lampada/markdown/nwt/gen.md')).size, testo.length);
  assert.equal((await fs.stat('.lampada/markdown')).type, 'folder');
  assert.equal(new TextDecoder().decode(await fs.read('.lampada/markdown/nwt/gen.md')), new TextDecoder().decode(testo), 'testo decompresso');
  assert.deepEqual([...new Uint8Array(await fs.read('.lampada/markdown/nwt/img.jpg'))], [255, 216, 9, 9], 'immagine così com\'è');
  assert.equal(ranges, 2, 'un pezzo per file, non il pacchetto intero');
  await fs.read('.lampada/markdown/nwt/gen.md'); assert.equal(ranges, 2, 'seconda volta dalla cache');
  // Scritto qui dentro .lampada: vale più del pacchetto
  await fs.write('.lampada/markdown/nwt/gen.md', 'mio');
  assert.equal(new TextDecoder().decode(await fs.read('.lampada/markdown/nwt/gen.md')), 'mio');
  // Riapertura: l'elenco viene dal browser, poi solo le modifiche
  const fs2 = await onedriveFs(); assert.equal((await fs2.list('Note Bibbia')).files.length, 4);
  console.log('tutto ok');
}
