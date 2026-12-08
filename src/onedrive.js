/*
 * Lampada web: il vault su OneDrive personale, nella cartella dell'app (App/Lampada), dove lo mette Lampada in Obsidian.
 * Il permesso chiesto a Microsoft vale solo per quella cartella: il resto di OneDrive non si vede.
 *
 * - Accesso: codice + PKCE dal browser (app registrata come "applicazione a pagina singola"), niente segreti.
 * - Elenco dei file: una volta tutto con /delta, poi solo le modifiche; resta nel browser (IndexedDB).
 * - Contenuto: scaricato quando serve e tenuto nel browser, finché OneDrive non dice che è cambiato (cTag).
 * - La biblioteca (.lampada) arriva a pacchetti (formato in src/onedrive.js di Lampada): .pacchetti/indice.json.gz dice
 *   dove sta ogni file, e di un pacchetto si chiedono a OneDrive solo i byte di quel file (i pacchetti piccoli, come
 *   le note, si scaricano interi). Un file scritto qui resta singolo accanto ai pacchetti e vale più di quello nel
 *   pacchetto; Lampada sul computer lo prende, rifà il pacchetto e lo toglie.
 */
import { idbGet, idbSet } from './vault.js';

// L'app di Lampada. Chi preferisce la propria scrive il suo ID nella pagina di prova (stesso indirizzo, stesso browser).
const LAMPADA_MS = '';
const AUTH = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
const SCOPE = 'Files.ReadWrite.AppFolder offline_access';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const TOKEN_KEY = 'lampada-od-token';
const INDEX_KEY = 'od-index';
const PACK_INDEX = '.pacchetti/indice.json.gz';

const ls = {
  get(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) { /* niente localStorage */ } },
};
const clientId = () => ls.get('lampada-ms-client') || LAMPADA_MS;
const redirect = () => location.origin + location.pathname;
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const enc = new TextEncoder();
const toBuf = (d) => (typeof d === 'string' ? enc.encode(d) : d instanceof ArrayBuffer ? new Uint8Array(d) : d);
const segs = (p) => p.split('/').map(encodeURIComponent).join('/');
const parentOf = (p) => p.split('/').slice(0, -1).join('/');
const nameOf = (p) => p.split('/').pop();

async function squeeze(bytes, format, inflate) {
  const stream = new Blob([bytes]).stream().pipeThrough(inflate ? new DecompressionStream(format) : new CompressionStream(format));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/* ---------------- Accesso ---------------- */

const available = () => location.protocol === 'https:' && !!clientId();
const signedIn = () => !!ls.get(TOKEN_KEY);

/** Va da Microsoft; si torna su questa pagina con ?code=…&state=od. */
async function signIn() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  sessionStorage.setItem('od-verifier', verifier);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', enc.encode(verifier)));
  const q = new URLSearchParams({ client_id: clientId(), response_type: 'code', redirect_uri: redirect(), scope: SCOPE, code_challenge: challenge, code_challenge_method: 'S256', state: 'od' });
  location.href = `${AUTH}/authorize?${q}`;
}

/**
 * Esci: toglie il permesso da questo browser e cancella tutto quello che Lampada web ha tenuto da OneDrive
 * (elenco, file già letti, dati delle note, impostazioni di questo browser). Il vault su OneDrive resta com'è.
 */
async function signOut() {
  ls.set(TOKEN_KEY, null);
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith('OneDrive-')) localStorage.removeItem(k);
  } catch (e) {
    /* niente localStorage */
  }
  await new Promise((res) => {
    const r = indexedDB.open('lampada-web', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onerror = res;
    r.onsuccess = () => {
      const tx = r.result.transaction('kv', 'readwrite');
      const store = tx.objectStore('kv');
      store.getAllKeys().onsuccess = (e) => {
        for (const k of e.target.result) if (typeof k === 'string' && (k.startsWith('od') || k === 'meta:OneDrive')) store.delete(k);
      };
      tx.oncomplete = res;
      tx.onerror = res;
    };
  });
}

async function tokenRequest(params) {
  const body = new URLSearchParams({ client_id: clientId(), scope: SCOPE, ...params });
  const j = await (await fetch(`${AUTH}/token`, { method: 'POST', body })).json();
  if (!j.access_token) throw new Error(j.error_description || j.error || 'accesso non riuscito');
  ls.set(TOKEN_KEY, JSON.stringify({ a: j.access_token, r: j.refresh_token, e: Date.now() + (j.expires_in - 120) * 1000 }));
}

/** Se la pagina è il ritorno da Microsoft, ritira il permesso. → 'ok', un messaggio d'errore, o null se non c'era niente. */
async function finishSignIn() {
  const q = new URLSearchParams(location.search);
  if (q.get('state') !== 'od') return null;
  history.replaceState(null, '', redirect());
  if (q.get('error')) return q.get('error_description') || q.get('error');
  try {
    await tokenRequest({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: redirect(), code_verifier: sessionStorage.getItem('od-verifier') });
    return 'ok';
  } catch (e) {
    return e.message;
  }
}

/** Il permesso dura un'ora e si rinnova da solo. Se anche il rinnovo è scaduto (24 ore) si torna da Microsoft. */
async function token(force) {
  const t = JSON.parse(ls.get(TOKEN_KEY) || 'null');
  if (!t) throw new Error('Non sei entrato in OneDrive.');
  if (!force && Date.now() < t.e) return t.a;
  try {
    await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.r });
  } catch (e) {
    ls.set(TOKEN_KEY, null); // solo il permesso scaduto: i file già letti restano
    await signIn();
    throw new Error('Accesso scaduto: rientro in OneDrive…');
  }
  return JSON.parse(ls.get(TOKEN_KEY)).a;
}

/** Una chiamata a Microsoft Graph: rinnova il permesso se serve e aspetta quando OneDrive chiede di rallentare. */
async function graph(url, opt = {}, tries = 0) {
  const r = await fetch(url.startsWith('http') ? url : GRAPH + url, { ...opt, headers: { Authorization: `Bearer ${await token(tries > 0 && opt._401)}`, ...opt.headers } });
  if (r.status === 401 && tries < 1) return graph(url, { ...opt, _401: true }, tries + 1);
  if ((r.status === 429 || r.status >= 500) && tries < 5) {
    await new Promise((res) => setTimeout(res, (Number(r.headers.get('Retry-After')) || 2 ** tries) * 1000));
    return graph(url, opt, tries + 1);
  }
  if (!r.ok) {
    const e = new Error(`OneDrive ${r.status}: ${(await r.text()).slice(0, 200)}`);
    e.status = r.status;
    throw e;
  }
  return r;
}
const json = async (url, opt) => (await graph(url, opt)).json();

/* ---------------- I file ---------------- */

/**
 * Il vault nella cartella dell'app, come gli altri modi di accesso (handleFs in vault.js): list, read, write, mkdir,
 * remove, rmdir, stat. In più sync(): rilegge le modifiche fatte altrove e dice quali percorsi sono cambiati.
 */
async function onedriveFs(progress) {
  const root = await json('/me/drive/special/approot?$select=id');
  const saved = await idbGet(INDEX_KEY);
  const st = saved && saved.root === root.id ? saved : { root: root.id, items: {}, delta: null };
  let packs = (await idbGet('od-packs')) || { c: null, files: {} };
  let byPath = new Map();
  let kids = new Map();

  const pathOf = (id, memo) => {
    if (id === st.root) return '';
    if (memo.has(id)) return memo.get(id);
    const it = st.items[id];
    const parent = it && (it.p === st.root ? '' : st.items[it.p] ? pathOf(it.p, memo) : null);
    const p = parent == null ? null : parent ? `${parent}/${it.n}` : it.n;
    memo.set(id, p);
    return p;
  };
  const rebuild = () => {
    const memo = new Map();
    byPath = new Map([['', { id: st.root, f: true }]]);
    kids = new Map([['', { files: [], folders: [] }]]);
    for (const id of Object.keys(st.items)) {
      const p = pathOf(id, memo);
      if (p != null) byPath.set(p, { id, ...st.items[id] });
    }
    // I file dei pacchetti, dove non c'è già un file vero; con le loro cartelle.
    for (const [p, e] of Object.entries(packs.files)) {
      if (byPath.has(p)) continue;
      const pk = byPath.get(`.pacchetti/${e[0]}.bin`);
      if (!pk) continue;
      byPath.set(p, { pk: pk.id, pc: pk.c, ps: pk.s, v: e, f: false, s: e[3], t: e[4], c: `${pk.c}@${e[1]}` });
      for (let d = parentOf(p); d && !byPath.has(d); d = parentOf(d)) byPath.set(d, { f: true, t: 0 });
    }
    for (const [p, it] of byPath) {
      if (!p) continue;
      if (it.f && !kids.has(p)) kids.set(p, { files: [], folders: [] });
      const k = kids.get(parentOf(p)) || kids.set(parentOf(p), { files: [], folders: [] }).get(parentOf(p));
      (it.f ? k.folders : k.files).push(nameOf(p));
    }
  };
  const keep = (it) => {
    st.items[it.id] = { n: it.name, p: it.parentReference?.id, f: !!it.folder, s: it.size || 0, t: Date.parse(it.lastModifiedDateTime) || 0, c: it.cTag || it.eTag || '' };
  };

  /** Chiede a OneDrive cosa è cambiato dall'ultima volta (la prima volta: tutto). → percorsi cambiati o tolti. */
  async function sync() {
    const before = new Map([...byPath].map(([p, it]) => [p, it.c]));
    let url = st.delta || `/me/drive/items/${st.root}/delta?$select=id,name,parentReference,folder,file,size,lastModifiedDateTime,cTag,eTag,deleted`;
    let n = 0;
    for (;;) {
      let page;
      try {
        page = await json(url);
      } catch (e) {
        if (e.status !== 410 || !st.delta) throw e;
        // L'elenco salvato è troppo vecchio per OneDrive: si riparte da capo.
        st.items = {};
        st.delta = null;
        url = `/me/drive/items/${st.root}/delta`;
        continue;
      }
      for (const it of page.value) {
        if (it.id === st.root) continue;
        if (it.deleted) delete st.items[it.id];
        else keep(it);
      }
      n += page.value.length;
      if (progress) progress(n);
      if (page['@odata.nextLink']) url = page['@odata.nextLink'];
      else {
        st.delta = page['@odata.deltaLink'];
        break;
      }
    }
    rebuild();
    // Indice dei pacchetti nuovo: si scarica (gzip) e si rifà l'elenco.
    const ix = byPath.get(PACK_INDEX);
    if (ix && ix.c !== packs.c) {
      const raw = await (await graph(`/me/drive/items/${ix.id}/content`)).arrayBuffer();
      const j = JSON.parse(new TextDecoder().decode(await squeeze(raw, 'gzip', true)));
      packs = { c: ix.c, files: j.files || {} };
      await idbSet('od-packs', packs);
      rebuild();
    }
    await idbSet(INDEX_KEY, st);
    const changed = [];
    for (const [p, it] of byPath) if (!it.f && before.get(p) !== it.c) changed.push(p);
    for (const p of before.keys()) if (!byPath.has(p)) changed.push(p);
    return before.size ? changed : [];
  }

  /** I byte off…off+len-1 di un pacchetto: l'indirizzo di download di OneDrive (vale circa un'ora) accetta Range. */
  const urls = new Map();
  // I pacchetti piccoli (le note, i dati) si scaricano interi una volta sola: centinaia di note = una richiesta.
  const whole = new Map();
  const SMALL = 8e6;
  function wholePack(it) {
    const k = `${it.pk}@${it.pc}`;
    if (!whole.has(k)) {
      for (const old of whole.keys()) if (old.startsWith(`${it.pk}@`)) whole.delete(old);
      whole.set(k, graph(`/me/drive/items/${it.pk}/content`).then((r) => r.arrayBuffer()).catch((e) => (whole.delete(k), Promise.reject(e))));
    }
    return whole.get(k);
  }
  async function range(id, off, len, retry) {
    let u = urls.get(id);
    if (!u || retry || Date.now() > u.until) {
      const j = await json(`/me/drive/items/${id}?$select=id,@microsoft.graph.downloadUrl`);
      u = { url: j['@microsoft.graph.downloadUrl'], until: Date.now() + 30 * 60e3 };
      urls.set(id, u);
    }
    const r = await fetch(u.url, { headers: { Range: `bytes=${off}-${off + len - 1}` } });
    if (!r.ok) {
      if (!retry) return range(id, off, len, true);
      throw new Error(`OneDrive ${r.status}`);
    }
    const buf = await r.arrayBuffer();
    return r.status === 206 ? buf : buf.slice(off, off + len);
  }

  const item = (p) => {
    const it = byPath.get(p);
    if (!it) throw Object.assign(new Error(`Non c'è su OneDrive: ${p}`), { code: 'ENOENT' });
    return it;
  };
  const remember = async (it) => {
    keep(it);
    rebuild();
    await idbSet(INDEX_KEY, st);
  };

  /** Le cartelle che esistono solo nei pacchetti non hanno id: si creano davvero quando serve scriverci dentro. */
  async function mkdir(p) {
    if (!p || byPath.get(p)?.id) return;
    await mkdir(parentOf(p));
    try {
      await remember(await json(`/me/drive/items/${item(parentOf(p)).id}/children`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: nameOf(p), folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }) }));
    } catch (e) {
      if (e.status !== 409) throw e;
      await sync(); // creata nel frattempo da un altro dispositivo
    }
  }

  async function write(p, data) {
    const bytes = toBuf(data);
    const at = `/me/drive/items/${st.root}:/${segs(p)}:`;
    let it;
    if (bytes.byteLength <= 4e6) {
      it = await json(`${at}/content`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes });
    } else {
      // Sopra i 4 MB OneDrive vuole una sessione di caricamento, a pezzi multipli di 320 KiB.
      const { uploadUrl } = await json(`${at}/createUploadSession`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }) });
      const CHUNK = 320 * 1024 * 30;
      for (let i = 0; i < bytes.byteLength; i += CHUNK) {
        const part = bytes.subarray(i, i + CHUNK);
        const r = await fetch(uploadUrl, { method: 'PUT', headers: { 'Content-Range': `bytes ${i}-${i + part.byteLength - 1}/${bytes.byteLength}` }, body: part });
        if (!r.ok) throw new Error(`OneDrive ${r.status}: ${(await r.text()).slice(0, 200)}`);
        if (r.status === 200 || r.status === 201) it = await r.json();
      }
    }
    await remember(it);
    await idbSet(`od:${p}`, { c: st.items[it.id].c, d: bytes.slice().buffer });
  }

  async function remove(p) {
    const id = item(p).id;
    if (!id) return; // dentro un pacchetto: lo toglie Lampada, quando cambia la biblioteca
    await graph(`/me/drive/items/${id}`, { method: 'DELETE' });
    for (const [q, it] of byPath) if (q === p || q.startsWith(`${p}/`)) delete st.items[it.id];
    delete st.items[id];
    rebuild();
    await idbSet(INDEX_KEY, st);
  }

  await sync();
  return {
    name: 'OneDrive',
    sync,
    async list(p) {
      const k = kids.get(p);
      if (!k) throw Object.assign(new Error(`Cartella non trovata: ${p}`), { code: 'ENOENT' });
      return { files: [...k.files], folders: [...k.folders] };
    },
    async read(p) {
      const it = item(p);
      const c = await idbGet(`od:${p}`);
      if (c && c.c === it.c) return c.d;
      let d;
      if (it.v) {
        const [, off, len, , , z] = it.v;
        const slice = it.ps <= SMALL ? (await wholePack(it)).slice(off, off + len) : await range(it.pk, off, len);
        d = z ? (await squeeze(slice, 'deflate-raw', true)).buffer : slice;
      } else d = await (await graph(`/me/drive/items/${it.id}/content`)).arrayBuffer();
      idbSet(`od:${p}`, { c: it.c, d });
      return d;
    },
    write: async (p, d) => {
      await mkdir(parentOf(p));
      await write(p, d);
    },
    mkdir,
    remove,
    rmdir: remove,
    async stat(p) {
      const it = byPath.get(p);
      if (!it) return null;
      return it.f ? { type: 'folder', size: 0, mtime: it.t, ctime: it.t } : { type: 'file', size: it.s, mtime: it.t, ctime: it.t };
    },
  };
}

export { available, signedIn, signIn, signOut, finishSignIn, onedriveFs };
