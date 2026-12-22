/**
 * ======================================================================
 *  FRIO CLONEX — bot de clonagem de servidores (Discord) — arquivo único
 * ======================================================================
 *  Hospedagem: Discloud (TYPE=bot)
 *  Banco:      Supabase (tabela chave/valor `clonex_kv`)
 *
 *  1) SUPABASE — rode este SQL uma vez (SQL Editor):
 *
 *     create table if not exists public.clonex_kv (
 *       key text primary key,
 *       value jsonb not null,
 *       updated_at timestamptz not null default now()
 *     );
 *     alter table public.clonex_kv enable row level security;
 *     -- sem policies: só a service_role key (usada pelo bot) acessa.
 *
 *  2) .env — preencha DISCORD_TOKEN, CLIENT_ID, SUPABASE_URL, SUPABASE_SERVICE_KEY
 *     (service_role, NUNCA a anon) e DEVELOPER_IDS.
 *
 *  3) Developer Portal → Bot → Privileged Gateway Intents: ligue "Message Content Intent"
 *     (necessária para +resgatar / !resgatar). Sem ela o bot sobe normalmente, só sem os
 *     comandos com prefixo.
 *
 *  4) Discloud: envie o zip com index.js, package.json, discloud.config e .env.
 *
 *  Fluxo: o bot fica instalado no servidor A (origem) e no B (destino); não há OAuth.
 *  Comandos: /clonex ajuda | config | call | dev   (clonar, resgatar key e sobre ficam em botões)
 *  Prefixo:  +resgatar  ou  !resgatar  (a key é apagada do chat assim que enviada)
 * ======================================================================
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Carregador mínimo de .env (sem dependência). Variáveis já definidas no host têm prioridade.
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch { /* sem .env: usa variáveis do ambiente */ }

/* ==================================================================== */
/*  PARTE 1 — MOTOR (lógica pura: plano, licenças, relatório)            */
/* ==================================================================== */
/* ------------------------------------------------------------------ */
/* Constantes                                                          */
/* ------------------------------------------------------------------ */
const T = { TEXT: 0, VOICE: 2, CATEGORY: 4, ANNOUNCEMENT: 5, STAGE: 13, FORUM: 15, MEDIA: 16 };
const TYPE_LABEL = { 0: 'texto', 2: 'voz', 4: 'categoria', 5: 'anúncios', 13: 'palco', 15: 'fórum', 16: 'mídia' };
const COMMUNITY_ONLY = new Set([T.ANNOUNCEMENT, T.STAGE, T.FORUM, T.MEDIA]);
const TOPIC_TYPES = new Set([T.TEXT, T.ANNOUNCEMENT, T.FORUM, T.MEDIA]);
const ADMIN_BIT = 0x8n;
const MANAGE_GUILD_BIT = 0x20n;

const DATA_CLASS = { found: 'Encontrado', inferred: 'Inferido', unavailable: 'Indisponível', simulated: 'Simulado' };
const CATEGORIES = {
  roles: 'Cargos',
  channels: 'Categorias e canais',
  settings: 'Configurações básicas',
  emojis: 'Emojis',
};
const ALWAYS_UNAVAILABLE = [
  ['Mensagens e histórico', 'fora do escopo do produto e não clonável pela API'],
  ['Membros e seus cargos', 'não é possível mover membros entre servidores'],
  ['Bots e integrações', 'cada bot precisa ser instalado manualmente'],
  ['Webhooks', 'dependem de tokens secretos que a API não expõe'],
  ['Stickers e eventos agendados', 'não suportados nesta versão'],
  ['Convites e logs de auditoria', 'não são clonáveis'],
];
const STATES = {
  idle: 'Não iniciada',
  waiting: 'Aguardando confirmação',
  running: 'Em execução',
  done: 'Concluída',
  partial: 'Concluída parcialmente',
  failed: 'Falhou',
  cancelled: 'Cancelada',
};

const PLANS = {
  teste: { label: 'Teste', perMonth: 3, modes: ['smart', 'selective'], botSource: false, emojis: false },
  pro: { label: 'Pro', perMonth: 30, modes: ['full', 'smart', 'selective'], botSource: true, emojis: true },
  ilimitado: { label: 'Ilimitado', perMonth: Infinity, modes: ['full', 'smart', 'selective'], botSource: true, emojis: true },
};

/* ------------------------------------------------------------------ */
/* Utilidades                                                          */
/* ------------------------------------------------------------------ */
const fmtNumber = (n) => Number(n || 0).toLocaleString('pt-BR');
const trunc = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, Math.max(0, n - 1)) + '…' : s; };
const isSnowflake = (s) => /^\d{17,20}$/.test(String(s || '').trim());
const monthKey = (d = new Date()) => d.toISOString().slice(0, 7);
const fmtDate = (ms) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—');
const big = (v) => { try { return BigInt(v ?? 0); } catch { return 0n; } };

function cleanHttpUrl(u) {
  try {
    const x = new URL(String(u).trim());
    return x.protocol === 'https:' || x.protocol === 'http:' ? x.toString() : null;
  } catch { return null; }
}
const isStreamUrl = (u) => /^https:\/\/(www\.)?(twitch\.tv|youtube\.com|youtu\.be)\/.+/i.test(String(u || '').trim());

function parseTemplateCode(input) {
  const s = String(input || '').trim();
  const m = s.match(/(?:discord\.new\/|discord(?:app)?\.com\/template\/)([\w-]+)/i);
  if (m) return m[1];
  return /^[\w-]{6,}$/.test(s) ? s : null;
}

function chunkLines(lines, max) {
  const pages = []; let cur = '';
  for (const l of lines) {
    if ((cur + l + '\n').length > max && cur) { pages.push(cur.trimEnd()); cur = ''; }
    cur += l + '\n';
  }
  if (cur.trim()) pages.push(cur.trimEnd());
  return pages.length ? pages : [''];
}

/* ------------------------------------------------------------------ */
/* Banco de dados: Supabase (tabela chave/valor com cache em memória)  */
/* ------------------------------------------------------------------ */
class Store {
  constructor(sb) {
    this.sb = sb;
    this.data = Store.defaults();
    this.snap = {};
    this.timer = null;
    this.flushing = false;
    this.again = false;
    this.ok = true;
    this.lastError = '';
  }
  static defaults() {
    return {
      config: { licenseRequired: true, maintenance: false },
      profile: {
        thumbnailUrl: '',
        bannerUrl: '',
        phrase: 'Transformando servidores. Simplificando comunidades.',
        verified: 0,
        manualAdjust: 0,
        visible: true,
      },
      presence: { status: 'online', type: null, name: '', url: '' },
      licenses: {},
      guilds: {},   // guildId -> { voiceModRoleIds: [] }
      ops: {},      // opId -> resumo
      countedOps: [],
      audit: [],
    };
  }
  static async create(url, key) {
    const { createClient } = require('@supabase/supabase-js');
    const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    const st = new Store(sb);
    await st.load();
    return st;
  }
  async load() {
    const { data, error } = await this.sb.from('clonex_kv').select('key,value');
    if (error) throw new Error(`Supabase: ${error.message} — a tabela clonex_kv existe? Rode o SQL do topo deste arquivo.`);
    const d = Store.defaults();
    for (const r of data || []) {
      if (!(r.key in d)) continue;
      const isObj = d[r.key] && typeof d[r.key] === 'object' && !Array.isArray(d[r.key]);
      d[r.key] = isObj ? { ...d[r.key], ...r.value } : r.value;
    }
    this.data = d;
    for (const k of Object.keys(d)) this.snap[k] = JSON.stringify(d[k]);
  }
  save(delay = 800) {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, delay);
  }
  async flush() {
    if (this.flushing) { this.again = true; return; }
    this.flushing = true;
    try {
      const rows = [];
      for (const k of Object.keys(this.data)) {
        const s = JSON.stringify(this.data[k]);
        if (s !== this.snap[k]) rows.push({ k, s });
      }
      if (rows.length) {
        const { error } = await this.sb.from('clonex_kv').upsert(rows.map((r) => ({ key: r.k, value: JSON.parse(r.s), updated_at: new Date().toISOString() })));
        if (error) { this.ok = false; this.lastError = error.message; console.error('[db] falha ao gravar:', error.message); this.save(10000); }
        else { for (const r of rows) this.snap[r.k] = r.s; this.ok = true; this.lastError = ''; }
      }
    } catch (e) { this.ok = false; this.lastError = e.message; console.error('[db] erro:', e.message); this.save(10000); }
    this.flushing = false;
    if (this.again) { this.again = false; this.save(); }
  }
  audit(actorId, action, detail = '') {
    this.data.audit.push({ t: Date.now(), actorId, action, detail: trunc(detail, 300) });
    if (this.data.audit.length > 1500) this.data.audit.splice(0, this.data.audit.length - 1500);
    this.save();
  }
  guild(id) {
    if (!this.data.guilds[id]) this.data.guilds[id] = {};
    const g = this.data.guilds[id];
    if (!Array.isArray(g.voiceModRoleIds)) g.voiceModRoleIds = [];
    if (!g.panel || typeof g.panel !== 'object') g.panel = {};
    if (typeof g.purchaseUrl !== 'string') g.purchaseUrl = '';
    if (typeof g.supportUrl !== 'string') g.supportUrl = '';
    if (g.panelRef === undefined) g.panelRef = null;
    return g;
  }
  displayedCount() {
    const p = this.data.profile;
    return Math.max(0, (p.verified || 0) + (p.manualAdjust || 0));
  }
  /** Incrementa o contador verificado uma única vez por operação (idempotente). */
  countOp(opId) {
    if (this.data.countedOps.includes(opId)) return false;
    this.data.countedOps.push(opId);
    if (this.data.countedOps.length > 3000) this.data.countedOps.shift();
    this.data.profile.verified = (this.data.profile.verified || 0) + 1;
    this.save();
    return true;
  }
}

/* ------------------------------------------------------------------ */
/* Licenças (validadas sempre no servidor; só o hash da chave é salvo)  */
/* ------------------------------------------------------------------ */
const hashKey = (k) => crypto.createHash('sha256').update(String(k).trim().toUpperCase()).digest('hex');
function newKey() {
  const p = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  return `CX-${p()}${p()}-${p()}${p()}-${p()}${p()}-${p()}${p()}`;
}
function licStatus(lic, now = Date.now()) {
  if (lic.revoked) return 'Revogada';
  if (lic.expiresAt && now > lic.expiresAt) return 'Expirada';
  return 'Ativa';
}
function createLicense(store, { plan, days, actorId }) {
  if (!PLANS[plan]) throw new Error('Plano inexistente.');
  const key = newKey();
  const h = hashKey(key);
  const now = Date.now();
  store.data.licenses[h] = {
    publicId: 'CX-' + h.slice(0, 8).toUpperCase(),
    plan,
    createdAt: now,
    createdBy: actorId,
    expiresAt: days > 0 ? now + days * 864e5 : null,
    revoked: false,
    ownerId: null,
    usage: {},
    events: [{ t: now, type: 'criada', by: actorId }],
  };
  store.audit(actorId, 'licenca.criar', `${store.data.licenses[h].publicId} plano=${plan} dias=${days || '∞'}`);
  store.save();
  return { key, publicId: store.data.licenses[h].publicId };
}
const findLicenseByPublicId = (store, pid) =>
  Object.values(store.data.licenses).find((l) => l.publicId === String(pid).trim().toUpperCase()) || null;

const ownerOf = (l) => l.ownerId ?? l.boundBy ?? null;
function activeLicense(store, userId) {
  return Object.values(store.data.licenses).find((l) => ownerOf(l) === userId && licStatus(l) === 'Ativa') || null;
}
function userLicense(store, userId) {
  const all = Object.values(store.data.licenses).filter((l) => ownerOf(l) === userId);
  if (!all.length) return null;
  return all.find((l) => licStatus(l) === 'Ativa') || all.sort((a, b) => b.createdAt - a.createdAt)[0];
}
function activateLicense(store, key, userId) {
  const lic = store.data.licenses[hashKey(key)];
  if (!lic) return { ok: false, reason: 'Chave inválida.' };
  const st = licStatus(lic);
  if (st !== 'Ativa') return { ok: false, reason: `Esta key está ${st.toLowerCase()}.` };
  const owner = ownerOf(lic);
  if (owner && owner !== userId) return { ok: false, reason: 'Esta key já foi resgatada por outra pessoa.' };
  if (owner === userId) return { ok: true, lic, already: true };
  const mine = activeLicense(store, userId);
  if (mine) return { ok: false, reason: `Você já possui a licença ${mine.publicId} ativa.` };
  lic.ownerId = userId;
  lic.events.push({ t: Date.now(), type: 'resgatada', by: userId });
  store.audit(userId, 'licenca.resgatar', lic.publicId);
  store.save();
  return { ok: true, lic };
}
/** Passa a posse da licença ativa de fromId para toId (e remove do atual). */
function transferLicense(store, fromId, toId) {
  const lic = activeLicense(store, fromId);
  if (!lic) return { ok: false, reason: 'Você não possui uma licença ativa para transferir.' };
  if (fromId === toId) return { ok: false, reason: 'Escolha outra pessoa.' };
  if (activeLicense(store, toId)) return { ok: false, reason: 'Essa pessoa já possui uma licença ativa.' };
  lic.ownerId = toId;
  lic.events.push({ t: Date.now(), type: 'transferida', by: fromId, to: toId });
  if (lic.events.length > 200) lic.events.splice(0, lic.events.length - 200);
  store.audit(fromId, 'licenca.transferir', `${lic.publicId} → ${toId}`);
  store.save();
  return { ok: true, lic };
}
const usageThisMonth = (lic) => (lic.usage && lic.usage[monthKey()]) || 0;
function recordUsage(store, userId) {
  const lic = activeLicense(store, userId);
  if (!lic) return;
  lic.usage[monthKey()] = usageThisMonth(lic) + 1;
  lic.events.push({ t: Date.now(), type: 'uso' });
  if (lic.events.length > 200) lic.events.splice(0, lic.events.length - 200);
  store.save();
}
/** Quem pode usar os recursos que exigem licença (se a licença for obrigatória, precisa ter uma ativa). */
const userHasAccess = (store, userId) => !store.data.config.licenseRequired || !!activeLicense(store, userId);
/** Retorna { ok, reason }. Sempre explica o motivo do bloqueio. */
function checkLicense(store, userId, { mode, source }) {
  if (store.data.config.maintenance) return { ok: false, reason: 'O CloneX está em manutenção. Novas operações estão temporariamente bloqueadas.' };
  if (!store.data.config.licenseRequired) return { ok: true };
  const lic = userLicense(store, userId);
  if (!lic) return { ok: false, reason: 'Você não tem uma licença. Resgate uma key no Menu do usuário.' };
  const st = licStatus(lic);
  if (st !== 'Ativa') return { ok: false, reason: `A licença ${lic.publicId} está ${st.toLowerCase()}.` };
  const plan = PLANS[lic.plan];
  if (!plan.modes.includes(mode)) return { ok: false, reason: `O plano ${plan.label} não inclui o modo ${mode}.` };
  if (source === 'bot' && !plan.botSource) return { ok: false, reason: `O plano ${plan.label} não inclui a fonte "bot na origem". Use um link de template.` };
  if (usageThisMonth(lic) >= plan.perMonth) return { ok: false, reason: `Limite mensal do plano ${plan.label} atingido (${plan.perMonth} clonagens).` };
  return { ok: true, lic };
}
/** Aceita link http(s), menção <#id> ou ID de canal. Retorna '' (vazio), URL ou null (inválido). */
function resolveLink(input, guildId) {
  const v = String(input || '').trim();
  if (!v) return '';
  const id = (v.match(/^<#(\d{17,20})>$/) || v.match(/^(\d{17,20})$/) || [])[1];
  const url = id ? `https://discord.com/channels/${guildId}/${id}` : cleanHttpUrl(v);
  return url && url.length <= 500 ? url : null;
}

/* ------------------------------------------------------------------ */
/* Snapshots                                                           */
/* ------------------------------------------------------------------ */
/** Converte a resposta de GET /guilds/templates/{code} em snapshot. */
function snapshotFromTemplate(tpl) {
  const g = tpl.serialized_source_guild || {};
  const roles = (g.roles || []).map((r, i) => ({
    id: String(r.id),
    name: r.name,
    color: r.color || 0,
    hoist: !!r.hoist,
    mentionable: !!r.mentionable,
    permissions: String(r.permissions_new ?? r.permissions ?? '0'),
    position: i, // templates não trazem posição: assume a ordem do array (ascendente) => Inferido
    managed: false,
    isEveryone: r.name === '@everyone',
  }));
  const channels = (g.channels || [])
    .filter((c) => [T.TEXT, T.VOICE, T.CATEGORY, T.ANNOUNCEMENT, T.STAGE, T.FORUM, T.MEDIA].includes(c.type))
    .map((c, i) => ({
      id: String(c.id),
      name: c.name,
      type: c.type,
      parentId: c.parent_id != null ? String(c.parent_id) : null,
      position: c.position ?? i,
      topic: c.topic || null,
      nsfw: !!c.nsfw,
      rateLimit: c.rate_limit_per_user || 0,
      bitrate: c.bitrate || null,
      userLimit: c.user_limit || 0,
      overwrites: (c.permission_overwrites || []).map((o) => ({
        id: String(o.id),
        kind: o.type === 0 || o.type === 'role' ? 'role' : 'member',
        allow: String(o.allow_new ?? o.allow ?? '0'),
        deny: String(o.deny_new ?? o.deny ?? '0'),
      })),
    }));
  return {
    kind: 'template',
    name: g.name || tpl.name || 'Template',
    sourceId: tpl.source_guild_id ? String(tpl.source_guild_id) : null,
    roles,
    channels,
    emojis: [],
    settings: {
      verificationLevel: g.verification_level,
      defaultNotifications: g.default_message_notifications,
      explicitFilter: g.explicit_content_filter,
    },
    availability: { roles: 'found', roleOrder: 'inferred', channels: 'found', overwrites: 'found', settings: 'found', emojis: 'unavailable' },
    notes: ['Templates do Discord não incluem emojis, mensagens, membros, bots nem webhooks.', 'A ordem (hierarquia) dos cargos é inferida pela ordem do template.'],
    meta: { templateCode: tpl.code, templateName: tpl.name, usageCount: tpl.usage_count },
  };
}

/* ------------------------------------------------------------------ */
/* Comparações                                                         */
/* ------------------------------------------------------------------ */
function compareRole(a, b, fields = ['color', 'hoist', 'mentionable', 'permissions']) {
  const d = [];
  for (const f of fields) {
    if (f === 'permissions') {
      if (big(a.permissions) !== big(b.permissions)) d.push({ field: f, from: b.permissions, to: a.permissions });
    } else if (a[f] !== b[f]) d.push({ field: f, from: b[f], to: a[f] });
  }
  return d;
}

function compareChannel(sc, dc, level, sNames, dNames) {
  const d = [];
  const eq = (f, to, from) => { if ((to ?? null) !== (from ?? null)) d.push({ field: f, from, to }); };
  if (level !== 'basic') {
    if (TOPIC_TYPES.has(sc.type)) {
      eq('topic', sc.topic || null, dc.topic || null);
      eq('nsfw', !!sc.nsfw, !!dc.nsfw);
      eq('rateLimit', sc.rateLimit || 0, dc.rateLimit || 0);
    }
    if (sc.type === T.VOICE) eq('userLimit', sc.userLimit || 0, dc.userLimit || 0);
  }
  if (level === 'max') {
    const norm = (ovs, names) => ovs.filter((o) => o.kind === 'role' && names.has(o.id))
      .map((o) => `${names.get(o.id).toLowerCase()}:${big(o.allow)}:${big(o.deny)}`).sort().join('|');
    if (norm(sc.overwrites, sNames) !== norm(dc.overwrites, dNames)) d.push({ field: 'overwrites', from: 'destino', to: 'origem' });
  }
  return d;
}

/* ------------------------------------------------------------------ */
/* Motor de plano                                                      */
/* ------------------------------------------------------------------ */
function takeMatch(map, used, key) {
  const m = map.get(String(key).toLowerCase());
  if (m && !used.has(m.id)) { used.add(m.id); return m; }
  return null;
}
const byPos = (a, b) => (a.position - b.position) || a.name.localeCompare(b.name);

/**
 * buildPlan(origem, destino, opções) -> plano (NÃO executa nada).
 * Ações: create | update | preserve | conflict | unavailable | ignored
 */
function buildPlan(src, dest, options = {}) {
  const o = { mode: 'smart', categories: new Set(Object.keys(CATEGORIES)), level: 'advanced', createMissing: true, updateDivergent: false, ...options };
  const cats = o.mode === 'selective' ? new Set(o.categories) : new Set(Object.keys(CATEGORIES));
  const useMatch = o.mode !== 'full';
  const apply = o.mode === 'full' || !!o.updateDivergent;
  const canCreate = o.mode === 'full' || !!o.createMissing;
  const bp = dest.meta.botPerms || {};
  const botTop = dest.meta.botTopRolePosition ?? Infinity;
  const items = [];
  const warnings = [];
  const unavailableCats = [];

  const rolesOK = !!(bp.administrator || bp.manageRoles);
  const chOK = !!(bp.administrator || bp.manageChannels);
  const guildOK = !!(bp.administrator || bp.manageGuild);
  const emojiOK = !!(bp.administrator || bp.manageEmojis);

  /* ---- Cargos ---- */
  const srcRoleNames = new Map(src.roles.map((r) => [r.id, r.name]));
  const destRoleNames = new Map(dest.roles.map((r) => [r.id, r.name]));
  if (cats.has('roles')) {
    const srcRoles = src.roles.filter((r) => !r.isEveryone).sort((a, b) => b.position - a.position);
    const destByName = new Map();
    for (const r of dest.roles.filter((x) => !x.isEveryone)) {
      const k = r.name.toLowerCase();
      if (!destByName.has(k)) destByName.set(k, r);
    }
    const used = new Set();
    for (const r of srcRoles) {
      const it = { kind: 'role', name: r.name, srcId: r.id, destId: null, action: 'create', reason: '', dataClass: 'found', diff: [], data: r };
      if (r.managed) { it.action = 'unavailable'; it.reason = 'cargo gerenciado por integração/bot'; }
      else {
        const m = useMatch ? takeMatch(destByName, used, r.name) : null;
        if (m) {
          it.destId = m.id; it.dataClass = 'inferred';
          it.diff = o.level === 'basic' ? [] : compareRole(r, m);
          if (!it.diff.length) { it.action = 'preserve'; it.reason = 'correspondência por nome'; }
          else if (!apply) { it.action = 'conflict'; it.reason = 'divergência não aplicada (alteração desativada)'; }
          else if (!rolesOK) { it.action = 'conflict'; it.reason = 'bot sem permissão Gerenciar Cargos'; }
          else if (m.position >= botTop) { it.action = 'conflict'; it.reason = 'cargo acima do cargo do bot'; }
          else it.action = 'update';
        } else if (!canCreate) { it.action = 'ignored'; it.reason = 'criação desativada pelo usuário'; }
        else if (!rolesOK) { it.action = 'unavailable'; it.reason = 'bot sem permissão Gerenciar Cargos'; }
      }
      items.push(it);
    }
    const se = src.roles.find((r) => r.isEveryone);
    const de = dest.roles.find((r) => r.isEveryone);
    if (se && de && o.level !== 'basic') {
      const diff = compareRole(se, de, ['permissions']);
      if (diff.length) {
        items.push({
          kind: 'role', name: '@everyone', srcId: se.id, destId: de.id, dataClass: 'found', diff, data: se,
          action: apply && rolesOK ? 'update' : 'conflict',
          reason: apply ? (rolesOK ? '' : 'bot sem permissão Gerenciar Cargos') : 'divergência não aplicada (alteração desativada)',
        });
      }
    }
  }

  /* ---- Categorias e canais ---- */
  if (cats.has('channels')) {
    const srcCats = src.channels.filter((c) => c.type === T.CATEGORY).sort(byPos);
    const srcOthers = src.channels.filter((c) => c.type !== T.CATEGORY);
    const destCats = dest.channels.filter((c) => c.type === T.CATEGORY);
    const catNameSrc = new Map(srcCats.map((c) => [c.id, c.name]));
    const catNameDest = new Map(destCats.map((c) => [c.id, c.name]));
    const destCatByName = new Map();
    for (const c of destCats) { const k = c.name.toLowerCase(); if (!destCatByName.has(k)) destCatByName.set(k, c); }
    const destChByKey = new Map();
    const destChByNameType = new Map();
    for (const c of dest.channels.filter((x) => x.type !== T.CATEGORY)) {
      const pk = c.parentId ? (catNameDest.get(c.parentId) || '') : '';
      const k = `${c.name.toLowerCase()}|${c.type}|${pk.toLowerCase()}`;
      if (!destChByKey.has(k)) destChByKey.set(k, c);
      const k2 = `${c.name.toLowerCase()}|${c.type}`;
      if (!destChByNameType.has(k2)) destChByNameType.set(k2, c);
    }
    const used = new Set();

    const decide = (c, m, extraMatch) => {
      const it = { kind: 'channel', type: c.type, name: c.name, srcId: c.id, parentSrcId: c.parentId, destId: null, action: 'create', reason: '', dataClass: 'found', diff: [], data: c };
      if (m) {
        it.destId = m.id; it.dataClass = 'inferred';
        it.diff = compareChannel(c, m, o.level, srcRoleNames, destRoleNames);
        if (extraMatch) { it.action = 'conflict'; it.reason = extraMatch; return it; }
        if (!it.diff.length) { it.action = 'preserve'; it.reason = 'correspondência por nome e tipo'; }
        else if (!apply) { it.action = 'conflict'; it.reason = 'divergência não aplicada (alteração desativada)'; }
        else if (!chOK) { it.action = 'conflict'; it.reason = 'bot sem permissão Gerenciar Canais'; }
        else it.action = 'update';
        return it;
      }
      if (!canCreate) { it.action = 'ignored'; it.reason = 'criação desativada pelo usuário'; }
      else if (!chOK) { it.action = 'unavailable'; it.reason = 'bot sem permissão Gerenciar Canais'; }
      else if (COMMUNITY_ONLY.has(c.type) && !dest.meta.hasCommunity) { it.action = 'unavailable'; it.reason = 'exige o recurso Comunidade ativo no destino'; }
      return it;
    };

    const emit = (c) => {
      let m = null; let extra = null;
      if (useMatch) {
        if (c.type === T.CATEGORY) m = takeMatch(destCatByName, used, c.name);
        else {
          const pk = c.parentId ? (catNameSrc.get(c.parentId) || '') : '';
          const exact = destChByKey.get(`${c.name.toLowerCase()}|${c.type}|${pk.toLowerCase()}`);
          if (exact && !used.has(exact.id)) { used.add(exact.id); m = exact; }
          else if (o.level === 'max') {
            const other = destChByNameType.get(`${c.name.toLowerCase()}|${c.type}`);
            if (other && !used.has(other.id)) {
              used.add(other.id); m = other;
              extra = `já existe em outra categoria ("${catNameDest.get(other.parentId) || 'sem categoria'}"); não será movido nem duplicado`;
            }
          }
        }
      }
      items.push(decide(c, m, extra));
    };

    srcOthers.filter((c) => !c.parentId || !catNameSrc.has(c.parentId)).sort(byPos).forEach(emit);
    for (const cat of srcCats) {
      emit(cat);
      srcOthers.filter((c) => c.parentId === cat.id).sort(byPos).forEach(emit);
    }
    if (o.mode === 'full' && dest.channels.length) {
      warnings.push(`O destino já possui ${dest.channels.length} canais/categorias. O Full Clone cria tudo de novo (pode duplicar) e NÃO apaga nada.`);
    }
  }

  /* ---- Configurações básicas ---- */
  if (cats.has('settings')) {
    const diff = [];
    for (const f of ['verificationLevel', 'defaultNotifications', 'explicitFilter']) {
      const to = src.settings?.[f];
      if (to != null && dest.settings?.[f] !== to) diff.push({ field: f, from: dest.settings?.[f], to });
    }
    items.push({
      kind: 'setting', name: 'Configurações básicas (verificação, notificações, filtro de conteúdo)', srcId: 'settings', destId: 'settings', dataClass: 'found', diff, data: src.settings,
      action: !diff.length ? 'preserve' : !apply ? 'conflict' : !guildOK ? 'conflict' : 'update',
      reason: !diff.length ? 'já iguais' : !apply ? 'divergência não aplicada (alteração desativada)' : !guildOK ? 'bot sem permissão Gerenciar Servidor' : '',
    });
  }

  /* ---- Emojis ---- */
  if (cats.has('emojis')) {
    if (src.availability?.emojis === 'unavailable') {
      unavailableCats.push({ category: 'Emojis', reason: src.kind === 'template' ? 'templates do Discord não incluem emojis (use a fonte "bot na origem")' : 'indisponível na origem' });
    } else {
      const destByName = new Map(dest.emojis.map((e) => [e.name.toLowerCase(), e]));
      let st = dest.emojis.filter((e) => !e.animated).length;
      let an = dest.emojis.filter((e) => e.animated).length;
      const limit = dest.meta.emojiLimit || 50;
      const used = new Set();
      for (const e of src.emojis) {
        const it = { kind: 'emoji', name: e.name, srcId: e.id, destId: null, action: 'create', reason: '', dataClass: 'found', diff: [], data: e };
        const m = useMatch ? takeMatch(destByName, used, e.name) : null;
        if (m) { it.destId = m.id; it.action = 'preserve'; it.dataClass = 'inferred'; it.reason = 'correspondência por nome'; }
        else if (!canCreate) { it.action = 'ignored'; it.reason = 'criação desativada pelo usuário'; }
        else if (!emojiOK) { it.action = 'unavailable'; it.reason = 'bot sem permissão Gerenciar Expressões'; }
        else if ((e.animated ? an : st) >= limit) { it.action = 'unavailable'; it.reason = 'limite de emojis do destino atingido'; }
        else if (e.animated) an++; else st++;
        items.push(it);
      }
    }
  }

  const ignoredCategories = Object.keys(CATEGORIES).filter((c) => !cats.has(c)).map((c) => CATEGORIES[c]);
  const totals = { create: 0, update: 0, preserve: 0, conflict: 0, unavailable: 0, ignored: 0 };
  for (const it of items) totals[it.action]++;
  return { options: { ...o, categories: [...cats] }, items, warnings, unavailableCats, ignoredCategories, totals, source: { kind: src.kind, name: src.name, availability: src.availability, notes: src.notes || [] } };
}

function planSignature(plan) {
  const s = plan.items.map((i) => `${i.kind}|${i.action}|${i.srcId}|${i.destId || ''}|${i.name}`).join('\n');
  return crypto.createHash('sha256').update(s).digest('hex');
}

/* ------------------------------------------------------------------ */
/* Renderização (prévia e relatório)                                   */
/* ------------------------------------------------------------------ */
const MARK = { create: '+', preserve: '=', update: '~', conflict: '!', unavailable: 'x', ignored: '-' };
const ACTION_LABEL = { create: 'Criar', preserve: 'Preservar', update: 'Alterar', conflict: 'Conflito (não aplicado)', unavailable: 'Indisponível', ignored: 'Ignorado' };

function itemLabel(it) {
  if (it.kind === 'role') return `@${it.name}`;
  if (it.kind === 'emoji') return `:${it.name}:`;
  if (it.kind === 'setting') return it.name;
  if (it.type === T.CATEGORY) return `[categoria] ${it.name}`;
  if (it.type === T.TEXT) return `#${it.name}`;
  return `[${TYPE_LABEL[it.type] || it.type}] ${it.name}`;
}

function itemLine(it, indent = '') {
  let s = `${MARK[it.action]} ${indent}${trunc(itemLabel(it), 44)}`;
  if (it.diff?.length && (it.action === 'update' || it.action === 'conflict')) s += `  [${it.diff.map((d) => d.field).join(', ')}]`;
  if (it.reason && it.action !== 'create') s += `  (${trunc(it.reason, 70)})`;
  return s;
}

function renderPlanPages(plan, max = 3300) {
  const lines = ['Legenda: + criar | = preservar | ~ alterar | ! conflito | x indisponível | - ignorado', ''];
  const sec = (title, kind) => {
    const arr = plan.items.filter((i) => i.kind === kind);
    if (!arr.length) return;
    lines.push(`== ${title} (${arr.length}) ==`);
    for (const it of arr) lines.push(itemLine(it, kind === 'channel' && it.parentSrcId && it.type !== T.CATEGORY ? '   ' : ''));
    lines.push('');
  };
  sec('CARGOS', 'role');
  sec('CATEGORIAS E CANAIS', 'channel');
  sec('CONFIGURAÇÕES', 'setting');
  sec('EMOJIS', 'emoji');
  if (lines.length === 2) lines.push('Nada a exibir para as categorias selecionadas.');
  return chunkLines(lines, max).map((p) => '```text\n' + p + '\n```');
}

function renderSummary(plan) {
  const t = plan.totals;
  const lines = [
    `Criar: **${t.create}** | Alterar: **${t.update}** | Preservar: **${t.preserve}**`,
    `Conflitos (não aplicados): **${t.conflict}** | Indisponíveis: **${t.unavailable}** | Ignorados: **${t.ignored}**`,
  ];
  return lines.join('\n');
}

function renderDataClasses(plan) {
  const av = plan.source.availability || {};
  const cls = (v) => DATA_CLASS[v] || v;
  const matched = plan.items.some((i) => i.dataClass === 'inferred');
  const lines = [
    `${DATA_CLASS.found}: cargos, canais e permissões de canais (${plan.source.kind === 'template' ? 'via template' : 'via bot na origem'})`,
  ];
  if (av.roleOrder === 'inferred') lines.push(`${DATA_CLASS.inferred}: hierarquia dos cargos (pela ordem do template)`);
  if (matched) lines.push(`${DATA_CLASS.inferred}: correspondências origem/destino (por nome e tipo)`);
  if (av.emojis === 'unavailable') lines.push(`${DATA_CLASS.unavailable}: emojis (fonte não fornece)`);
  lines.push(`${DATA_CLASS.unavailable}: mensagens, membros, bots, webhooks`);
  return lines.join('\n');
}

/* ---- Estado final e relatório ---- */
function finalizeOp(op) {
  const oks = op.results.filter((r) => r.status === 'ok');
  const fails = op.results.filter((r) => r.status === 'fail');
  if (op.cancelled) op.state = STATES.cancelled;
  else if (fails.length && !oks.length) op.state = STATES.failed;
  else if (fails.length) op.state = STATES.partial;
  else op.state = STATES.done;
  return op.state;
}

function reportData(op) {
  const plan = op.plan;
  const executed = new Set(op.results.map((r) => `${r.kind}|${r.name}|${r.action}`));
  const success = op.results.filter((r) => r.status === 'ok');
  const failed = op.results.filter((r) => r.status === 'fail');
  const preserved = plan.items.filter((i) => i.action === 'preserve');
  const notCloned = [];
  for (const i of plan.items) {
    if (i.action === 'unavailable' || i.action === 'conflict') notCloned.push(`${itemLabel(i)} — ${i.reason || 'sem motivo informado'}`);
    if ((i.action === 'create' || i.action === 'update') && !executed.has(`${i.kind}|${i.name}|${i.action}`)) notCloned.push(`${itemLabel(i)} — não executado (operação cancelada)`);
  }
  for (const u of plan.unavailableCats) notCloned.push(`${u.category} — ${u.reason}`);
  for (const n of op.notes || []) notCloned.push(n);
  for (const [n, r] of ALWAYS_UNAVAILABLE) notCloned.push(`${n} — ${r}`);
  const ignored = [
    ...plan.ignoredCategories.map((c) => `${c} — categoria não selecionada`),
    ...plan.items.filter((i) => i.action === 'ignored').map((i) => `${itemLabel(i)} — ${i.reason}`),
  ];
  return { success, failed, preserved, notCloned, ignored };
}

const warnSuffix = (r) => (r.warn ? ` (ressalva: ${r.warn})` : '');

function buildReportText(op) {
  const d = reportData(op);
  const L = [];
  L.push('FRIO CLONEX — RELATÓRIO FINAL');
  L.push(`Operação: ${op.id}`);
  L.push(`Estado: ${op.state}`);
  L.push(`Modo: ${op.mode} | Fonte: ${op.source} | Início: ${fmtDate(op.startedAt)} | Fim: ${fmtDate(op.endedAt)}`);
  if (op.state === STATES.cancelled) L.push('Atenção: a operação foi cancelada; ações já concluídas NÃO foram desfeitas.');
  L.push('', `CONCLUÍDO COM SUCESSO (${d.success.length})`);
  d.success.forEach((r) => L.push(`  [${r.action === 'create' ? 'criado' : 'alterado'}] ${r.label}${warnSuffix(r)}`));
  L.push(`  Preservados (já existentes): ${d.preserved.length}`);
  L.push('', `NÃO CLONADO, COM JUSTIFICATIVA (${d.notCloned.length})`);
  d.notCloned.forEach((x) => L.push(`  ${x}`));
  L.push('', `FALHOU DURANTE A EXECUÇÃO (${d.failed.length})`);
  d.failed.forEach((r) => L.push(`  ${r.label} — ${r.reason}`));
  L.push('', `IGNORADOS POR ESCOLHA DO USUÁRIO (${d.ignored.length})`);
  d.ignored.forEach((x) => L.push(`  ${x}`));
  return L.join('\n');
}

function reportFields(op) {
  const d = reportData(op);
  const fmt = (arr, max = 8) => {
    if (!arr.length) return 'Nenhum.';
    const shown = arr.slice(0, max).map((x) => `• ${trunc(x, 110)}`);
    if (arr.length > max) shown.push(`…e mais ${arr.length - max} (veja o arquivo anexo)`);
    return trunc(shown.join('\n'), 1000);
  };
  return [
    { name: `Concluído com sucesso (${d.success.length})`, value: fmt(d.success.map((r) => `${r.action === 'create' ? 'Criado' : 'Alterado'}: ${r.label}${warnSuffix(r)}`)) + `\nPreservados: ${d.preserved.length}` },
    { name: `Não clonado, com justificativa (${d.notCloned.length})`, value: fmt(d.notCloned, 6) },
    { name: `Falhou durante a execução (${d.failed.length})`, value: fmt(d.failed.map((r) => `${r.label} — ${r.reason}`)) },
    { name: `Ignorados por escolha do usuário (${d.ignored.length})`, value: fmt(d.ignored, 5) },
  ];
}

/* ==================================================================== */
/*  PARTE 2 — DISCORD                                                    */
/* ==================================================================== */
const {
  Client, GatewayIntentBits, SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  StringSelectMenuBuilder, RoleSelectMenuBuilder, UserSelectMenuBuilder, ChannelSelectMenuBuilder, ChannelType, ModalBuilder, TextInputBuilder, TextInputStyle,
  PermissionFlagsBits: PF, MessageFlags, AttachmentBuilder, ActivityType, OverwriteType, Events, REST, Routes,
} = require('discord.js');

const ENV = process.env;
const TOKEN = ENV.DISCORD_TOKEN;
const CLIENT_ID = ENV.CLIENT_ID;
const PREFIX_ON = String(ENV.PREFIX_COMMANDS || 'true').toLowerCase() !== 'false';
const DEV_IDS = new Set((ENV.DEVELOPER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean));
const DEV_GUILD_ID = (ENV.GUILD_ID || '').trim();
const COLOR = 0x23275c;
const EPH = MessageFlags.Ephemeral;

/** Emojis personalizados do projeto: preencha com '<:nome:id>'. Vazio = sem emoji (nada genérico). */
const EMOJI = { clone: '', voice: '', key: '', dev: '' };

let store; // Store (Supabase) — criado no boot
let voice = null;
try { voice = require('@discordjs/voice'); } catch { /* voz indisponível */ }

let client; // criado no boot (makeClient)

/* ----------------------------- helpers de UI ----------------------------- */
const isDev = (id) => DEV_IDS.has(String(id));
const embed = (title, desc) => new EmbedBuilder().setColor(COLOR).setTitle(title).setDescription(desc || null).setFooter({ text: 'Frio CloneX' });
const row = (...c) => new ActionRowBuilder().addComponents(...c);
const btn = (id, label, style = ButtonStyle.Secondary, disabled = false, emoji = '') => {
  const b = new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setDisabled(disabled);
  if (emoji) b.setEmoji(emoji);
  return b;
};
const linkBtn = (label, url) => new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(url);
const sel = (id, placeholder, options, { min = 1, max = 1, disabled = false } = {}) =>
  new StringSelectMenuBuilder().setCustomId(id).setPlaceholder(placeholder).setMinValues(min).setMaxValues(max).setDisabled(disabled)
    .addOptions(options.map((o) => {
      const x = { label: trunc(o.label, 100), value: String(o.value), default: !!o.default };
      if (o.description) x.description = trunc(o.description, 100);
      return x;
    }));
function modal(id, title, fields) {
  const m = new ModalBuilder().setCustomId(id).setTitle(title);
  m.addComponents(...fields.map((f) => {
    const t = new TextInputBuilder().setCustomId(f.id).setLabel(f.label).setStyle(f.long ? TextInputStyle.Paragraph : TextInputStyle.Short)
      .setRequired(f.required !== false).setMaxLength(f.max || 100);
    if (f.ph) t.setPlaceholder(f.ph);
    if (f.value) t.setValue(String(f.value));
    return row(t);
  }));
  return m;
}
const userMsg = (e) => trunc(e?.message || String(e), 300);
const yn = (b) => (b ? 'Sim' : 'Não');
const field = (i, id) => i.fields.getTextInputValue(id).trim();

/* ------------------------------- constantes ------------------------------ */
const exprPerm = PF.ManageGuildExpressions ?? PF.ManageEmojisAndStickers;
const DEST_PERMS = [PF.ManageRoles, PF.ManageChannels, PF.ManageGuild, exprPerm, PF.CreateGuildExpressions, PF.ViewChannel, PF.SendMessages, PF.EmbedLinks, PF.AttachFiles, PF.ManageMessages, PF.ReadMessageHistory, PF.Connect, PF.Speak]
  .filter(Boolean).reduce((a, b) => a | b, 0n);
const ORIGIN_PERMS = PF.ViewChannel;
const inviteUrl = (guildId, perms) =>
  `https://discord.com/oauth2/authorize?client_id=${CLIENT_ID}&scope=${encodeURIComponent('bot applications.commands')}&permissions=${perms}&guild_id=${guildId}&disable_guild_select=true`;

/* ----------------------------- sessões em memória ----------------------------- */
const sessions = new Map();
const running = new Map();      // guildId -> op
const runningById = new Map();  // opId -> op
const voiceMeta = new Map();    // guildId -> { requesterId, channelId, at, conn }
const voiceSel = new Map();     // `${guildId}:${userId}` -> channelId
const devDraft = new Map();     // userId -> rascunho de status/atividade
const attempts = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [k, s] of sessions) if (now - s.touched > 30 * 60e3) sessions.delete(k);
}, 60e3).unref();

function tooManyAttempts(uid) {
  const now = Date.now();
  const a = (attempts.get(uid) || []).filter((t) => now - t < 600e3);
  a.push(now); attempts.set(uid, a);
  return a.length > 5;
}

function newSession(i) {
  const sid = crypto.randomBytes(4).toString('hex');
  const s = {
    sid, userId: i.user.id, channelId: i.channelId, originId: '', destId: i.guildId, template: null,
    originCheck: null, destCheck: null, botInOrigin: false, ctx: i, touched: Date.now(),
    opts: { mode: 'smart', categories: ['roles', 'channels'], level: 'advanced', createMissing: true, updateDivergent: false, source: null },
    plan: null, pages: [], page: 0, srcSnap: null, destSnap: null, sig: null,
  };
  sessions.set(sid, s);
  return s;
}

/* ----------------------------- snapshots do Discord ----------------------------- */
async function snapshotFromGuild(guild, { origin = false } = {}) {
  const [roles, channels, emojis] = await Promise.all([guild.roles.fetch(), guild.channels.fetch(), guild.emojis.fetch().catch(() => new Map())]);
  const me = guild.members.me;
  const p = me?.permissions;
  const snap = {
    kind: origin ? 'bot' : 'guild',
    name: guild.name,
    sourceId: guild.id,
    roles: [...roles.values()].map((r) => ({
      id: r.id, name: r.name, color: r.color, hoist: r.hoist, mentionable: r.mentionable,
      permissions: r.permissions.bitfield.toString(), position: r.position, managed: r.managed, isEveryone: r.id === guild.id,
    })),
    channels: [...channels.values()].filter((c) => c && [T.TEXT, T.VOICE, T.CATEGORY, T.ANNOUNCEMENT, T.STAGE, T.FORUM, T.MEDIA].includes(c.type)).map((c) => ({
      id: c.id, name: c.name, type: c.type, parentId: c.parentId || null, position: c.rawPosition ?? c.position ?? 0,
      topic: c.topic ?? null, nsfw: !!c.nsfw, rateLimit: c.rateLimitPerUser || 0, bitrate: c.bitrate || null, userLimit: c.userLimit || 0,
      overwrites: [...(c.permissionOverwrites?.cache?.values() || [])].map((o) => ({
        id: o.id, kind: o.type === OverwriteType.Role ? 'role' : 'member', allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString(),
      })),
    })),
    emojis: [...emojis.values()].filter((e) => !e.managed).map((e) => ({ id: e.id, name: e.name, animated: e.animated, url: e.imageURL() })),
    settings: { verificationLevel: guild.verificationLevel, defaultNotifications: guild.defaultMessageNotifications, explicitFilter: guild.explicitContentFilter },
    availability: { roles: 'found', roleOrder: 'found', channels: 'found', overwrites: 'found', settings: 'found', emojis: 'found' },
    notes: origin ? ['Somente canais e cargos visíveis ao bot foram lidos. Canais privados sem acesso do bot não aparecem.'] : [],
    meta: {
      guildId: guild.id,
      hasCommunity: guild.features.includes('COMMUNITY'),
      maxBitrate: guild.maximumBitrate || 96000,
      emojiLimit: [50, 100, 150, 250][guild.premiumTier] || 50,
      botTopRolePosition: me ? me.roles.highest.position : 0,
      botPerms: p ? {
        administrator: p.has(PF.Administrator), manageRoles: p.has(PF.ManageRoles), manageChannels: p.has(PF.ManageChannels),
        manageGuild: p.has(PF.ManageGuild), manageEmojis: p.has(exprPerm),
      } : {},
    },
  };
  if (origin && p && !p.has(PF.Administrator)) snap.notes.push('O bot não é Administrador na origem; a leitura pode estar incompleta.');
  return snap;
}

const fetchTemplate = (code) => client.rest.get(`/guilds/templates/${code}`);

async function loadSource(s) {
  if (s.opts.source === 'bot') {
    const g = client.guilds.cache.get(s.originId);
    if (!g) throw new Error('O bot não está mais no servidor de origem.');
    return snapshotFromGuild(g, { origin: true });
  }
  const tpl = await fetchTemplate(s.template.code);
  const snap = snapshotFromTemplate(tpl);
  if (snap.sourceId !== s.originId) throw new Error('O template não pertence ao servidor de origem informado.');
  return snap;
}

async function buildFresh(s) {
  const dest = client.guilds.cache.get(s.destId);
  if (!dest) throw new Error('O bot não está no servidor de destino.');
  const [srcSnap, destSnap] = await Promise.all([loadSource(s), snapshotFromGuild(dest)]);
  const plan = buildPlan(srcSnap, destSnap, { ...s.opts, categories: new Set(s.opts.categories) });
  return { srcSnap, destSnap, plan, sig: planSignature(plan) };
}

/* ----------------------------- verificações ----------------------------- */
async function refreshChecks(s) {
  if (!isSnowflake(s.destId)) s.destCheck = { ok: false, reason: 'Defina o ID do servidor de destino.' };
  else {
    const g = client.guilds.cache.get(s.destId);
    if (!g) s.destCheck = { ok: false, reason: 'O bot não está no servidor de destino.', missingBot: true };
    else {
      try {
        const m = await g.members.fetch(s.userId);
        const ok = g.ownerId === s.userId || m.permissions.has(PF.Administrator) || isDev(s.userId);
        s.destCheck = ok ? { ok: true, name: g.name } : { ok: false, reason: 'Você precisa ser Administrador do servidor de destino.' };
      } catch { s.destCheck = { ok: false, reason: 'Você não é membro do servidor de destino.' }; }
    }
  }
  s.botInOrigin = !!(s.originId && client.guilds.cache.has(s.originId));
  s.originCheck = null;
  if (s.originId && s.botInOrigin) {
    const g = client.guilds.cache.get(s.originId);
    try {
      const m = await g.members.fetch(s.userId);
      const ok = g.ownerId === s.userId || m.permissions.has(PF.Administrator) || m.permissions.has(PF.ManageGuild) || isDev(s.userId);
      s.originCheck = ok ? { ok: true, name: g.name, full: g.members.me.permissions.has(PF.Administrator) }
        : { ok: false, reason: 'Você precisa ter Administrador ou Gerenciar Servidor na origem.' };
    } catch { s.originCheck = { ok: false, reason: 'Você não é membro do servidor de origem.' }; }
  }
  if (s.template) s.template.idMatch = !!s.originId && s.template.sourceId === s.originId;
}
function sourcesAvailable(s) {
  const a = [];
  if (s.template?.idMatch) a.push('template');
  if (s.botInOrigin && s.originCheck?.ok) a.push('bot');
  return a;
}
const isReady = (s) => !!s.destCheck?.ok && sourcesAvailable(s).length > 0;

/* ----------------------------- telas da sessão ----------------------------- */
function renderMain(s) {
  const lic = userLicense(store, s.userId);
  const av = sourcesAvailable(s);
  const dc = s.destCheck; const oc = s.originCheck;
  const destLine = !s.destId ? 'Não definido' : dc?.ok ? `ID \`${s.destId}\`\nOK — ${dc.name}; você é administrador`
    : `ID \`${s.destId}\`\n${dc?.missingBot ? 'Pendente' : 'Erro'} — ${dc?.reason || 'verificando'}${dc?.missingBot ? ' (use "Adicionar bot ao destino")' : ''}`;
  const originLine = !s.originId ? 'Não definida'
    : !s.botInOrigin ? `ID \`${s.originId}\`\nPendente — o bot não está na origem (use "Adicionar bot à origem")`
      : oc?.ok ? `ID \`${s.originId}\`\nOK — ${oc.name}; você tem permissão de gerência${oc.full ? '' : '\nAviso — o bot não é Administrador lá: só o que ele enxerga será lido'}`
        : `ID \`${s.originId}\`\nErro — ${oc?.reason || 'verificando'}`;
  const tpl = s.template ? (s.template.idMatch ? `OK — "${trunc(s.template.name, 40)}" corresponde à origem` : `Erro — o template pertence a outro servidor (\`${s.template.sourceId}\`)`) : 'Não informado (opcional)';
  const licLine = !lic ? 'Sem licença ativa na sua conta' : `${lic.publicId} — plano ${PLANS[lic.plan].label} (${licStatus(lic)})`;
  const e = embed('Frio CloneX — Clonagem de servidor', 'O bot precisa estar nos servidores **A (origem)** e **B (destino)**. Defina os IDs, adicione o bot nos dois e siga para a prévia.\nNada é alterado antes da sua confirmação explícita.')
    .addFields(
      { name: 'Servidor B — Destino', value: destLine },
      { name: 'Servidor A — Origem', value: originLine },
      { name: 'Template (alternativa)', value: tpl },
      { name: 'Sua licença', value: licLine },
      { name: 'Fontes prontas', value: av.length ? av.map((x) => (x === 'bot' ? 'Bot na origem' : 'Template')).join(' + ') : 'Nenhuma ainda' },
    );
  return {
    embeds: [e], content: '',
    components: [
      row(
        btn(`cx:s:def:${s.sid}`, 'Definir servidores', ButtonStyle.Primary),
        s.destId ? linkBtn('Adicionar bot ao destino', inviteUrl(s.destId, DEST_PERMS)) : btn(`cx:s:n1:${s.sid}`, 'Adicionar bot ao destino', ButtonStyle.Secondary, true),
        s.originId ? linkBtn('Adicionar bot à origem', inviteUrl(s.originId, ORIGIN_PERMS)) : btn(`cx:s:n3:${s.sid}`, 'Adicionar bot à origem', ButtonStyle.Secondary, true),
      ),
      row(btn(`cx:s:tpl:${s.sid}`, 'Usar link de template', ButtonStyle.Secondary, !s.originId), btn(`cx:s:ref:${s.sid}`, 'Atualizar')),
      row(btn(`cx:s:go:${s.sid}`, 'Continuar', ButtonStyle.Success, !isReady(s), EMOJI.clone), btn(`cx:s:close:${s.sid}`, 'Fechar', ButtonStyle.Danger)),
    ],
  };
}

const MODE_LABEL = { full: 'Full Clone', smart: 'Smart Clone', selective: 'Seletivo' };
const LEVEL_LABEL = { basic: 'Básico', advanced: 'Avançado', max: 'Precisão máxima' };

function renderConfig(s) {
  const av = sourcesAvailable(s);
  if (!av.includes(s.opts.source)) s.opts.source = av.includes('bot') ? 'bot' : av[0];
  const o = s.opts; const full = o.mode === 'full';
  const e = embed('Configurar clonagem', 'Escolha o modo e o nível. A prévia só será gerada quando você pedir.')
    .addFields(
      { name: 'Modo', value: MODE_LABEL[o.mode], inline: true },
      { name: 'Nível de análise', value: full ? 'Não se aplica ao Full' : LEVEL_LABEL[o.level], inline: true },
      { name: 'Fonte', value: o.source === 'bot' ? 'Bot na origem' : 'Template', inline: true },
      { name: 'Categorias', value: o.mode === 'selective' ? o.categories.map((c) => CATEGORIES[c]).join(', ') : 'Todas', inline: true },
      { name: 'Criar ausentes', value: full ? 'Sim (Full)' : yn(o.createMissing), inline: true },
      { name: 'Alterar divergentes', value: full ? 'Sim (Full)' : yn(o.updateDivergent), inline: true },
    )
    .addFields({ name: 'O que cada modo faz', value: '**Full**: cria tudo da origem (não apaga nada; pode duplicar).\n**Smart**: compara por nome/tipo, preserva o que já existe e cria só o que falta.\n**Seletivo**: igual ao Smart, mas só nas categorias escolhidas.' });
  return {
    embeds: [e], content: '',
    components: [
      row(sel(`cx:s:mode:${s.sid}`, 'Modo', Object.entries(MODE_LABEL).map(([v, l]) => ({ label: l, value: v, default: o.mode === v })))),
      row(sel(`cx:s:cats:${s.sid}`, 'Categorias (modo Seletivo)', Object.entries(CATEGORIES).map(([v, l]) => ({ label: l, value: v, default: o.categories.includes(v) })), { min: 1, max: 4, disabled: o.mode !== 'selective' })),
      row(sel(`cx:s:lvl:${s.sid}`, 'Nível de análise', Object.entries(LEVEL_LABEL).map(([v, l]) => ({ label: l, value: v, default: o.level === v })), { disabled: full })),
      row(
        btn(`cx:s:src:${s.sid}`, `Fonte: ${o.source === 'bot' ? 'Bot na origem' : 'Template'}`, ButtonStyle.Secondary, av.length < 2),
        btn(`cx:s:cm:${s.sid}`, `Criar ausentes: ${yn(o.createMissing)}`, ButtonStyle.Secondary, full),
        btn(`cx:s:ud:${s.sid}`, `Alterar divergentes: ${yn(o.updateDivergent)}`, ButtonStyle.Secondary, full),
      ),
      row(btn(`cx:s:back:${s.sid}`, 'Voltar'), btn(`cx:s:prev:${s.sid}`, 'Gerar prévia', ButtonStyle.Success)),
    ],
  };
}

function renderPreview(s) {
  const p = s.plan; const first = s.page === 0;
  const e = embed(`Prévia — página ${s.page + 1}/${s.pages.length}`, s.pages[s.page])
    .addFields({ name: 'Resumo', value: renderSummary(p) });
  if (first) {
    e.addFields({ name: 'Classificação dos dados', value: trunc(renderDataClasses(p), 1000) });
    const notes = [...p.warnings, ...p.source.notes];
    if (notes.length) e.addFields({ name: 'Avisos', value: trunc(notes.map((n) => `• ${n}`).join('\n'), 1000) });
  }
  const nothing = p.totals.create + p.totals.update === 0;
  return {
    embeds: [e], content: '',
    components: [
      row(btn(`cx:s:pg:${s.sid}:p`, 'Anterior', ButtonStyle.Secondary, s.page === 0), btn(`cx:s:pg:${s.sid}:n`, 'Próxima', ButtonStyle.Secondary, s.page >= s.pages.length - 1), btn(`cx:s:cfg:${s.sid}`, 'Voltar à configuração')),
      row(btn(`cx:s:cfm:${s.sid}`, nothing ? 'Nada a alterar' : 'Confirmar e executar', ButtonStyle.Danger, nothing), btn(`cx:s:back:${s.sid}`, 'Cancelar')),
    ],
  };
}

function renderProgress(op) {
  const pct = op.total ? Math.floor((op.done / op.total) * 100) : 100;
  const bar = '█'.repeat(Math.floor(pct / 5)) + '░'.repeat(20 - Math.floor(pct / 5));
  const e = embed('Clonagem em execução', `\`${bar}\` ${pct}%\n${op.done}/${op.total} ações\nAtual: ${trunc(op.current || '—', 80)}${op.cancelRequested ? '\n**Cancelamento solicitado…** ações já concluídas não serão desfeitas.' : ''}`);
  return { embeds: [e], content: '', components: [row(btn(`cx:o:cancel:${op.id}`, 'Cancelar operação', ButtonStyle.Danger, op.cancelRequested))] };
}

async function buildPreview(s) {
  const f = await buildFresh(s);
  Object.assign(s, { srcSnap: f.srcSnap, destSnap: f.destSnap, plan: f.plan, sig: f.sig, pages: renderPlanPages(f.plan), page: 0 });
}

/* ----------------------------- fluxo da sessão ----------------------------- */
async function sessionFlow(i, action, sid, arg) {
  const s = sessions.get(sid);
  if (!s) return i.reply({ content: 'Esta sessão expirou. Abra o Menu do usuário e clique em Clonar Servidor.', flags: EPH });
  if (i.user.id !== s.userId) return i.reply({ content: 'Este painel pertence a outro usuário.', flags: EPH });
  s.touched = Date.now(); s.ctx = i;

  switch (action) {
    case 'def':
      return i.showModal(modal(`cx:s:defm:${sid}`, 'Definir servidores', [
        { id: 'origin', label: 'ID do servidor de origem', value: s.originId, ph: 'Ex.: 123456789012345678' },
        { id: 'dest', label: 'ID do servidor de destino', value: s.destId, ph: 'Ex.: 123456789012345678' },
      ]));
    case 'defm': {
      const o = field(i, 'origin'); const d = field(i, 'dest');
      if (!isSnowflake(o) || !isSnowflake(d)) return i.reply({ content: 'IDs inválidos. Use o ID numérico do servidor (ative o modo desenvolvedor e clique em "Copiar ID").', flags: EPH });
      if (o === d) return i.reply({ content: 'Origem e destino não podem ser o mesmo servidor.', flags: EPH });
      if (o !== s.originId) s.template = null;
      s.originId = o; s.destId = d;
      await i.deferUpdate(); await refreshChecks(s);
      return i.editReply(renderMain(s));
    }
    case 'tpl':
      return i.showModal(modal(`cx:s:tplm:${sid}`, 'Link de template', [{ id: 'link', label: 'Link do template (discord.new/...)', ph: 'https://discord.new/XXXXXXXX', max: 200 }]));
    case 'tplm': {
      const code = parseTemplateCode(field(i, 'link'));
      if (!code) return i.reply({ content: 'Link de template inválido.', flags: EPH });
      await i.deferUpdate();
      try {
        const tpl = await fetchTemplate(code);
        s.template = { code, name: tpl.name, sourceId: String(tpl.source_guild_id || '') };
      } catch (e) { await i.followUp({ content: 'Template não encontrado, apagado ou inválido.', flags: EPH }); }
      await refreshChecks(s);
      return i.editReply(renderMain(s));
    }
    case 'ref': await i.deferUpdate(); await refreshChecks(s); return i.editReply(renderMain(s));
    case 'go':
      await i.deferUpdate(); await refreshChecks(s);
      return i.editReply(isReady(s) ? renderConfig(s) : renderMain(s));
    case 'cfg': return i.update(renderConfig(s));
    case 'back': return i.update(renderMain(s));
    case 'close': sessions.delete(sid); return i.update({ content: 'Painel fechado.', embeds: [], components: [] });
    case 'mode':
      s.opts.mode = i.values[0];
      if (s.opts.mode === 'selective' && !s.opts.categories.length) s.opts.categories = ['roles', 'channels'];
      return i.update(renderConfig(s));
    case 'cats': s.opts.categories = i.values; return i.update(renderConfig(s));
    case 'lvl': s.opts.level = i.values[0]; return i.update(renderConfig(s));
    case 'src': { const av = sourcesAvailable(s); s.opts.source = av.find((x) => x !== s.opts.source) || s.opts.source; return i.update(renderConfig(s)); }
    case 'cm': s.opts.createMissing = !s.opts.createMissing; return i.update(renderConfig(s));
    case 'ud': s.opts.updateDivergent = !s.opts.updateDivergent; return i.update(renderConfig(s));
    case 'prev': {
      await i.deferUpdate();
      try { await buildPreview(s); } catch (e) {
        await i.followUp({ content: `Não foi possível gerar a prévia: ${userMsg(e)}`, flags: EPH });
        return;
      }
      return i.editReply(renderPreview(s));
    }
    case 'pg':
      if (!s.plan) return i.reply({ content: 'Gere a prévia primeiro.', flags: EPH });
      s.page = Math.max(0, Math.min(s.pages.length - 1, s.page + (arg === 'n' ? 1 : -1)));
      return i.update(renderPreview(s));
    case 'cfm': {
      if (!s.plan) return i.reply({ content: 'Gere a prévia primeiro.', flags: EPH });
      const lc = checkLicense(store, s.userId, { mode: s.opts.mode, source: s.opts.source });
      if (!lc.ok) return i.reply({ content: `Bloqueado: ${lc.reason}`, flags: EPH });
      if (running.has(s.destId)) return i.reply({ content: 'Já existe uma operação em andamento neste destino.', flags: EPH });
      return i.showModal(modal(`cx:s:cfmm:${sid}`, 'Confirmar execução', [{ id: 't', label: 'Digite CONFIRMAR para executar', ph: 'CONFIRMAR', max: 20 }]));
    }
    case 'cfmm': {
      if (field(i, 't').toUpperCase() !== 'CONFIRMAR') return i.reply({ content: 'Confirmação incorreta. Nada foi executado.', flags: EPH });
      await i.deferUpdate();
      const lc = checkLicense(store, s.userId, { mode: s.opts.mode, source: s.opts.source });
      if (!lc.ok) return i.followUp({ content: `Bloqueado: ${lc.reason}`, flags: EPH });
      if (running.has(s.destId)) return i.followUp({ content: 'Já existe uma operação em andamento neste destino.', flags: EPH });
      await refreshChecks(s);
      if (!s.destCheck?.ok) return i.followUp({ content: `Bloqueado: ${s.destCheck?.reason}`, flags: EPH });
      let fresh;
      try { fresh = await buildFresh(s); } catch (e) { return i.followUp({ content: `Não foi possível revalidar: ${userMsg(e)}`, flags: EPH }); }
      if (fresh.sig !== s.sig) {
        Object.assign(s, { srcSnap: fresh.srcSnap, destSnap: fresh.destSnap, plan: fresh.plan, sig: fresh.sig, pages: renderPlanPages(fresh.plan), page: 0 });
        await i.followUp({ content: 'Origem ou destino mudou desde a prévia. Nada foi executado; revise a nova prévia.', flags: EPH });
        return i.editReply(renderPreview(s));
      }
      return executeOperation(s, i);
    }
    default: return undefined;
  }
}

/* ----------------------------- execução ----------------------------- */
const errMsg = (e) => trunc(e?.rawError?.message || e?.message || String(e), 160);

async function executeOperation(s, i) {
  const guild = client.guilds.cache.get(s.destId);
  const op = {
    id: crypto.randomUUID(), guildId: s.destId, userId: s.userId, mode: s.opts.mode, source: s.opts.source, plan: s.plan,
    state: STATES.running, startedAt: Date.now(), results: [], notes: [], done: 0, current: '', cancelRequested: false, cancelled: false,
  };
  const steps = s.plan.items.filter((x) => x.action === 'create' || x.action === 'update');
  op.total = steps.length;
  running.set(s.destId, op); runningById.set(op.id, op);
  store.audit(s.userId, 'clonar.inicio', `${op.id} dest=${s.destId} modo=${op.mode} fonte=${op.source}`);

  const roleMap = new Map(); const chMap = new Map();
  const se = s.srcSnap.roles.find((r) => r.isEveryone);
  if (se) roleMap.set(se.id, guild.id);
  for (const it of s.plan.items) {
    if (!it.destId) continue;
    if (it.kind === 'role') roleMap.set(it.srcId, it.destId);
    if (it.kind === 'channel') chMap.set(it.srcId, it.destId);
  }
  const reason = `Frio CloneX — operação ${op.id.slice(0, 8)}`;
  let dropped = 0; let memberOv = 0;
  const mapOverwrites = (ovs) => {
    const out = [];
    for (const o of ovs || []) {
      if (o.kind !== 'role') { memberOv++; continue; }
      const did = roleMap.get(o.id);
      if (!did) { dropped++; continue; }
      out.push({ id: did, type: OverwriteType.Role, allow: big(o.allow), deny: big(o.deny) });
    }
    return out;
  };

  const doStep = async (it) => {
    if (it.kind === 'role') {
      const r = it.data;
      if (it.action === 'create') {
        const base = { name: r.name, color: r.color, hoist: r.hoist, mentionable: r.mentionable, reason };
        let created; let warn;
        try { created = await guild.roles.create({ ...base, permissions: big(r.permissions) }); } catch (e) {
          if (e.code !== 50013) throw e;
          created = await guild.roles.create({ ...base, permissions: big(r.permissions) & guild.members.me.permissions.bitfield });
          warn = 'permissões reduzidas ao que o bot possui';
        }
        if (!created?.id) throw new Error('A API não confirmou a criação.');
        roleMap.set(it.srcId, created.id);
        return { warn };
      }
      if (r.isEveryone) { await guild.roles.everyone.setPermissions(big(r.permissions), reason); return {}; }
      const patch = { reason };
      for (const d of it.diff) patch[d.field] = d.field === 'permissions' ? big(d.to) : d.to;
      const role = guild.roles.cache.get(it.destId) || await guild.roles.fetch(it.destId);
      await role.edit(patch);
      return {};
    }
    if (it.kind === 'channel') {
      const c = it.data;
      if (it.action === 'create') {
        const o = { name: c.name, type: c.type, reason };
        const pid = c.parentId ? chMap.get(c.parentId) : null;
        if (pid) o.parent = pid;
        if (TOPIC_TYPES.has(c.type)) {
          if (c.topic) o.topic = c.topic.slice(0, 1024);
          if (c.nsfw) o.nsfw = true;
          if (c.rateLimit) o.rateLimitPerUser = c.rateLimit;
        }
        if (c.type === T.VOICE) {
          o.bitrate = Math.min(c.bitrate || 64000, s.destSnap.meta.maxBitrate || 96000);
          if (c.userLimit) o.userLimit = c.userLimit;
        }
        o.permissionOverwrites = mapOverwrites(c.overwrites);
        const ch = await guild.channels.create(o);
        if (!ch?.id) throw new Error('A API não confirmou a criação.');
        chMap.set(it.srcId, ch.id);
        return c.parentId && !pid ? { warn: 'categoria pai não existe no destino; criado sem categoria' } : {};
      }
      const ch = guild.channels.cache.get(it.destId) || await guild.channels.fetch(it.destId);
      const patch = { reason };
      for (const d of it.diff) {
        if (d.field === 'rateLimit') patch.rateLimitPerUser = d.to;
        else if (d.field === 'overwrites') patch.permissionOverwrites = mapOverwrites(c.overwrites);
        else patch[d.field] = d.to;
      }
      await ch.edit(patch);
      return {};
    }
    if (it.kind === 'setting') {
      const map = { verificationLevel: 'verificationLevel', defaultNotifications: 'defaultMessageNotifications', explicitFilter: 'explicitContentFilter' };
      const patch = { reason };
      for (const d of it.diff) patch[map[d.field]] = d.to;
      await guild.edit(patch);
      return {};
    }
    if (it.kind === 'emoji') {
      const e = it.data;
      const created = await guild.emojis.create({ attachment: e.url, name: e.name.replace(/\W/g, '_').padEnd(2, '_'), reason });
      if (!created?.id) throw new Error('A API não confirmou a criação.');
      return {};
    }
    return {};
  };

  let lastEdit = 0;
  const tick = async (force = false) => {
    if (!force && Date.now() - lastEdit < 2500) return;
    lastEdit = Date.now();
    try { await i.editReply(renderProgress(op)); } catch { /* token expirado: segue sem progresso visual */ }
  };
  await tick(true);

  for (const it of steps) {
    if (op.cancelRequested) { op.cancelled = true; break; }
    op.current = `${ACTION_LABEL[it.action]}: ${itemLabel(it)}`;
    const rec = { kind: it.kind, name: it.name, action: it.action, label: itemLabel(it) };
    try { const r = await doStep(it); op.results.push({ ...rec, status: 'ok', warn: r?.warn }); } catch (e) {
      op.results.push({ ...rec, status: 'fail', reason: errMsg(e) });
    }
    op.done++;
    await tick();
  }

  op.endedAt = Date.now();
  if (dropped) op.notes.push(`${dropped} sobrescritas de permissão — o cargo correspondente não existe no destino`);
  if (memberOv) op.notes.push(`${memberOv} sobrescritas de membros específicos — membros não são clonados`);
  finalizeOp(op);
  if (op.state === STATES.done) store.countOp(op.id);
  if (op.state === STATES.done || op.state === STATES.partial) recordUsage(store, op.userId);
  store.data.ops[op.id] = {
    t: op.endedAt, guildId: op.guildId, userId: op.userId, mode: op.mode, source: op.source, state: op.state,
    ok: op.results.filter((r) => r.status === 'ok').length, fail: op.results.filter((r) => r.status === 'fail').length,
  };
  const keys = Object.keys(store.data.ops);
  if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete store.data.ops[k];
  store.audit(op.userId, 'clonar.fim', `${op.id} estado=${op.state}`);
  running.delete(op.guildId); runningById.delete(op.id);

  const e = embed(`Operação ${op.state}`, op.state === STATES.cancelled ? 'Cancelada pelo usuário. Ações já concluídas **não** foram desfeitas.' : `Relatório final da operação \`${op.id.slice(0, 8)}\`.`)
    .addFields(reportFields(op));
  const payload = { embeds: [e], components: [], content: '', files: [new AttachmentBuilder(Buffer.from(buildReportText(op), 'utf8'), { name: `clonex-relatorio-${op.id.slice(0, 8)}.txt` })] };
  try { await i.editReply(payload); } catch {
    try { await i.user.send(payload); } catch { try { await i.channel?.send(payload); } catch { /* sem canal para entregar */ } }
  }
}

async function opFlow(i, action, opId) {
  const op = runningById.get(opId);
  if (!op) return i.reply({ content: 'Esta operação já terminou.', flags: EPH });
  if (i.user.id !== op.userId && !isDev(i.user.id)) return i.reply({ content: 'Somente quem iniciou a operação pode cancelá-la.', flags: EPH });
  if (action === 'cancel') {
    op.cancelRequested = true;
    store.audit(i.user.id, 'clonar.cancelar', op.id);
    return i.update(renderProgress(op));
  }
  return undefined;
}

/* ----------------------------- /clonex call (voz) ----------------------------- */
const canVoice = (member, g) => isDev(member.id) || g.ownerId === member.id || member.permissions.has(PF.Administrator)
  || (store.guild(g.id).voiceModRoleIds || []).some((r) => member.roles.cache.has(r));
const isVoiceAdmin = (member, g) => isDev(member.id) || g.ownerId === member.id || member.permissions.has(PF.Administrator);

function renderVoice(g, member, note = '') {
  const conn = voice?.getVoiceConnection(g.id);
  const curId = conn?.joinConfig.channelId || null;
  const key = `${g.id}:${member.id}`;
  const chosen = voiceSel.get(key) || curId;
  const vcs = [...g.channels.cache.filter((c) => c.type === T.VOICE && c.viewable).values()].sort((a, b) => a.rawPosition - b.rawPosition).slice(0, 25);
  const meta = voiceMeta.get(g.id);
  const chosenCh = chosen ? g.channels.cache.get(chosen) : null;
  const perms = chosenCh ? g.members.me && chosenCh.permissionsFor(g.members.me) : null;
  const e = embed('Central de voz', note || null).addFields(
    { name: 'Estado atual', value: conn ? `Conectado em <#${curId}>${meta?.at ? ` desde <t:${Math.floor(meta.at / 1000)}:R>` : ''}` : 'Desconectado', inline: true },
    { name: 'Solicitante', value: conn && meta?.channelId === curId ? `<@${meta.requesterId}>` : '—', inline: true },
    { name: 'Canal selecionado', value: chosenCh ? `<#${chosen}>${perms ? `\nConectar: ${yn(perms.has(PF.Connect))} | Falar: ${yn(perms.has(PF.Speak))}` : ''}` : 'Nenhum' },
  );
  if (!voice) e.addFields({ name: 'Aviso', value: 'O módulo @discordjs/voice não está instalado neste host.' });
  const rows = [];
  if (vcs.length) rows.push(row(sel('cx:v:sel', 'Selecionar canal de voz', vcs.map((c) => ({ label: c.name, value: c.id, description: `${c.members.size} conectado(s)`, default: c.id === chosen })))));
  rows.push(row(btn('cx:v:join', 'Entrar no canal', ButtonStyle.Success, !chosen || !voice, EMOJI.voice), btn('cx:v:leave', 'Desconectar', ButtonStyle.Danger, !conn), btn('cx:v:ref', 'Atualizar')));
  if (isVoiceAdmin(member, g)) rows.push(row(btn('cx:v:pol', 'Política de acesso')));
  return { embeds: [e], components: rows, content: '' };
}

async function voiceJoin(g, member, chId) {
  if (!voice) return { ok: false, msg: 'Módulo de voz indisponível.' };
  const ch = g.channels.cache.get(chId);
  if (!ch || ch.type !== T.VOICE) return { ok: false, msg: 'Canal inválido.' };
  const p = ch.permissionsFor(g.members.me);
  if (!p?.has(PF.ViewChannel) || !p.has(PF.Connect)) return { ok: false, msg: 'O bot não tem permissão para ver/conectar nesse canal.' };
  if (ch.full && !p.has(PF.Administrator)) return { ok: false, msg: 'O canal está lotado.' };
  const existing = voice.getVoiceConnection(g.id);
  if (existing && existing.joinConfig.channelId === chId && existing.state.status === voice.VoiceConnectionStatus.Ready) return { ok: true, msg: 'O bot já está conectado nesse canal.' };
  if (existing) { try { existing.destroy(); } catch { /* ignore */ } }
  const conn = voice.joinVoiceChannel({ channelId: chId, guildId: g.id, adapterCreator: g.voiceAdapterCreator, selfDeaf: true });
  try { await voice.entersState(conn, voice.VoiceConnectionStatus.Ready, 15000); } catch {
    try { conn.destroy(); } catch { /* ignore */ }
    return { ok: false, msg: 'Não foi possível conectar (tempo esgotado).' };
  }
  voiceMeta.set(g.id, { requesterId: member.id, channelId: chId, at: Date.now(), conn });
  conn.on(voice.VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([voice.entersState(conn, voice.VoiceConnectionStatus.Signalling, 5000), voice.entersState(conn, voice.VoiceConnectionStatus.Connecting, 5000)]);
    } catch { try { conn.destroy(); } catch { /* ignore */ } }
  });
  conn.on(voice.VoiceConnectionStatus.Destroyed, () => { if (voiceMeta.get(g.id)?.conn === conn) voiceMeta.delete(g.id); });
  store.audit(member.id, 'voz.entrar', `guild=${g.id} canal=${chId}`);
  return { ok: true, msg: `Conectado em <#${chId}>.` };
}

async function voiceFlow(i, action) {
  const g = i.guild;
  if (!g) return undefined;
  const member = i.member;
  if (!canVoice(member, g)) return i.reply({ content: 'Você não tem permissão para usar a central de voz deste servidor.', flags: EPH });
  const key = `${g.id}:${i.user.id}`;
  switch (action) {
    case 'sel': voiceSel.set(key, i.values[0]); return i.update(renderVoice(g, member));
    case 'ref': return i.update(renderVoice(g, member));
    case 'join': {
      const chId = voiceSel.get(key);
      if (!chId) return i.update(renderVoice(g, member, 'Selecione um canal primeiro.'));
      await i.deferUpdate();
      const r = await voiceJoin(g, member, chId);
      if (!r.ok) store.audit(i.user.id, 'voz.erro', `guild=${g.id} canal=${chId} ${r.msg}`);
      return i.editReply(renderVoice(g, member, r.msg));
    }
    case 'leave':
      return i.update({ embeds: [embed('Confirmar desconexão', 'Deseja desconectar o bot do canal de voz?')], components: [row(btn('cx:v:leaveok', 'Confirmar', ButtonStyle.Danger), btn('cx:v:leaveno', 'Voltar'))] });
    case 'leaveno': return i.update(renderVoice(g, member));
    case 'leaveok': {
      const conn = voice?.getVoiceConnection(g.id);
      if (conn) { try { conn.destroy(); } catch { /* ignore */ } voiceMeta.delete(g.id); store.audit(i.user.id, 'voz.sair', `guild=${g.id}`); }
      return i.update(renderVoice(g, member, conn ? 'Desconectado.' : 'O bot já estava desconectado.'));
    }
    case 'pol': {
      if (!isVoiceAdmin(member, g)) return i.reply({ content: 'Somente administradores.', flags: EPH });
      const cur = store.guild(g.id).voiceModRoleIds || [];
      const rs = new RoleSelectMenuBuilder().setCustomId('cx:v:polsel').setPlaceholder('Cargos moderadores autorizados').setMinValues(0).setMaxValues(10);
      if (cur.length) rs.setDefaultRoles(...cur);
      return i.update({ embeds: [embed('Política de acesso — voz', 'Administradores sempre têm acesso. Escolha os cargos moderadores que também poderão usar a central de voz.')], components: [row(rs), row(btn('cx:v:polback', 'Voltar'))] });
    }
    case 'polsel': {
      if (!isVoiceAdmin(member, g)) return i.reply({ content: 'Somente administradores.', flags: EPH });
      const old = store.guild(g.id).voiceModRoleIds || [];
      store.guild(g.id).voiceModRoleIds = i.values;
      store.audit(i.user.id, 'voz.politica', `guild=${g.id} ${old.length}→${i.values.length} cargos`);
      store.save();
      return i.update(renderVoice(g, member, 'Política de acesso atualizada.'));
    }
    case 'polback': return i.update(renderVoice(g, member));
    default: return undefined;
  }
}

/* ----------------------------- perfil público ----------------------------- */
async function renderProfile() {
  const p = store.data.profile;
  const num = fmtNumber(store.displayedCount());
  const e = embed(null, null);
  const files = [];
  try {
    const { createCanvas, loadImage } = require('@napi-rs/canvas');
    const W = 900; const H = 300;
    const cv = createCanvas(W, H); const c = cv.getContext('2d');
    const g = c.createLinearGradient(0, 0, W, H); g.addColorStop(0, '#0b0d1f'); g.addColorStop(1, '#23275c');
    c.fillStyle = g; c.fillRect(0, 0, W, H);
    if (p.bannerUrl) {
      try {
        const bi = await loadImage(p.bannerUrl);
        const sc = Math.max(W / bi.width, H / bi.height);
        c.drawImage(bi, (W - bi.width * sc) / 2, (H - bi.height * sc) / 2, bi.width * sc, bi.height * sc);
        c.fillStyle = 'rgba(11,13,31,0.62)'; c.fillRect(0, 0, W, H);
      } catch { /* sem banner */ }
    }
    if (p.thumbnailUrl) {
      try { const img = await loadImage(p.thumbnailUrl); c.save(); c.beginPath(); c.arc(150, 150, 100, 0, Math.PI * 2); c.clip(); c.drawImage(img, 50, 50, 200, 200); c.restore(); } catch { /* sem thumbnail */ }
    }
    c.fillStyle = '#9fa6ff'; c.font = 'bold 30px sans-serif'; c.fillText('Servidores Clonados', 300, 80);
    c.fillStyle = '#ffffff'; c.font = 'bold 96px sans-serif'; c.fillText(num, 300, 185);
    c.fillStyle = '#c8cbe8'; c.font = '24px sans-serif'; c.fillText(trunc(p.phrase, 60), 300, 245);
    files.push(new AttachmentBuilder(cv.toBuffer('image/png'), { name: 'banner.png' }));
    e.setImage('attachment://banner.png');
  } catch {
    e.setTitle('Servidores Clonados').setDescription(`# ${num}\n${p.phrase}`);
    if (p.thumbnailUrl) e.setThumbnail(p.thumbnailUrl);
    if (p.bannerUrl) e.setImage(p.bannerUrl);
  }
  return { embeds: [e], files, content: '' };
}

/* ----------------------------- Developer Center ----------------------------- */
const HOME_BTN = () => row(btn('cx:d:home', 'Voltar'));
function devHome() {
  const e = embed('Developer Center', 'Área restrita. Toda alteração é registrada com autor, data e valores anterior/novo.');
  return {
    embeds: [e], content: '',
    components: [
      row(btn('cx:d:ov', 'Visão geral'), btn('cx:d:id', 'Identidade do bot'), btn('cx:d:lc', 'Licenças', ButtonStyle.Secondary, false, EMOJI.key)),
      row(btn('cx:d:cg', 'Config. globais'), btn('cx:d:lg', 'Histórico e logs'), btn('cx:d:close', 'Fechar', ButtonStyle.Danger)),
    ],
  };
}
function devOverview() {
  const lics = Object.values(store.data.licenses);
  const cnt = (s) => lics.filter((l) => licStatus(l) === s).length;
  const e = embed('Visão geral e saúde').addFields(
    { name: 'Gateway', value: `Ping ${client.ws.ping} ms\nServidores: ${client.guilds.cache.size}\nUptime: ${Math.floor(process.uptime() / 60)} min`, inline: true },
    { name: 'Recursos', value: `Memória: ${(process.memoryUsage().rss / 1048576).toFixed(0)} MB\nSessões: ${sessions.size}\nOperações: ${running.size}\nVoz: ${voice ? voice.getVoiceConnections().size : 'n/d'}`, inline: true },
    { name: 'Banco (Supabase)', value: store.ok ? 'Sincronizado' : `Falha: ${trunc(store.lastError, 200)}`, inline: true },
    { name: 'Licenças', value: `Ativas: ${cnt('Ativa')} | Expiradas: ${cnt('Expirada')} | Revogadas: ${cnt('Revogada')}` },
    { name: 'Contador', value: `Verificado: ${fmtNumber(store.data.profile.verified)} | Exibido: ${fmtNumber(store.displayedCount())}` },
    { name: 'Flags', value: `Licença obrigatória: ${yn(store.data.config.licenseRequired)} | Manutenção: ${yn(store.data.config.maintenance)} | Comandos com prefixo: ${PREFIX_ON ? 'ligados' : 'desligados'}` },
  );
  return { embeds: [e], components: [row(btn('cx:d:ov', 'Atualizar'), btn('cx:d:home', 'Voltar'))], content: '' };
}
function devIdentity() {
  const u = client.user;
  const e = embed('Identidade do bot', 'Gerencie como o Frio CloneX aparece para o público.').setThumbnail(u.displayAvatarURL())
    .addFields({ name: 'Perfil público', value: 'Banner, thumbnail, frase e contador de servidores clonados.' },
      { name: 'Status e atividade', value: 'Presença, atividade e transmissão.' },
      { name: 'Personalização visual', value: 'Nome, avatar e banner do bot.' });
  return { embeds: [e], components: [row(btn('cx:d:pf', 'Perfil público'), btn('cx:d:st', 'Status e atividade'), btn('cx:d:idv', 'Nome, avatar e banner')), row(btn('cx:d:home', 'Voltar'))], content: '' };
}
function devVisual() {
  const u = client.user;
  const e = embed('Personalização visual').addFields({ name: 'Nome', value: u.username, inline: true }, { name: 'ID', value: u.id, inline: true })
    .setThumbnail(u.displayAvatarURL()).setDescription('Alterações de nome têm limite de frequência do Discord.');
  return { embeds: [e], components: [row(btn('cx:d:idn', 'Alterar nome'), btn('cx:d:ida', 'Alterar avatar'), btn('cx:d:idb', 'Alterar banner')), row(btn('cx:d:id', 'Voltar'))], content: '' };
}
function devProfile() {
  const p = store.data.profile;
  const e = embed('Perfil público').addFields(
    { name: 'Contador exibido', value: fmtNumber(store.displayedCount()), inline: true },
    { name: 'Verificado', value: fmtNumber(p.verified), inline: true },
    { name: 'Ajuste manual', value: String(p.manualAdjust), inline: true },
    { name: 'Frase', value: p.phrase || '—' },
    { name: 'Thumbnail', value: p.thumbnailUrl || 'Nenhuma' },
    { name: 'Banner da faixa', value: p.bannerUrl || 'Nenhum (fundo padrão)' },
    { name: 'Exibição pública (botão "Sobre o bot" em /clonex ajuda)', value: p.visible ? 'Ativada' : 'Desativada' },
  ).setFooter({ text: 'Contagem verificada e ajuste manual são separados.' });
  return {
    embeds: [e], content: '',
    components: [
      row(btn('cx:d:pfe', 'Editar visual'), btn('cx:d:pfa', 'Ajustar contador'), btn('cx:d:pft', `Exibição: ${p.visible ? 'Ativada' : 'Desativada'}`)),
      row(btn('cx:d:pfp', 'Prévia'), btn('cx:d:pfh', 'Histórico'), btn('cx:d:pfc', 'Restaurar contador')),
      row(btn('cx:d:pfr', 'Restaurar padrão', ButtonStyle.Danger), btn('cx:d:id', 'Voltar')),
    ],
  };
}
function devProfileHistory() {
  const lines = store.data.audit.filter((x) => /^(perfil|bot)\./.test(x.action)).slice(-15).reverse()
    .map((x) => `<t:${Math.floor(x.t / 1000)}:R> <@${x.actorId}> \`${x.action}\` ${trunc(x.detail, 110)}`);
  const e = embed('Histórico do perfil', lines.length ? trunc(lines.join('\n'), 3900) : 'Nenhuma alteração registrada ainda.');
  return { embeds: [e], components: [row(btn('cx:d:pf', 'Voltar'))], content: '' };
}
const STATUS_OPTS = [['online', 'Online'], ['idle', 'Ausente'], ['dnd', 'Não perturbe'], ['invisible', 'Invisível']];
const TYPE_OPTS = [['none', 'Nenhuma atividade'], ['Playing', 'Jogando'], ['Listening', 'Ouvindo'], ['Watching', 'Assistindo'], ['Streaming', 'Transmitindo (Streaming)']];
function devStatus(uid) {
  const d = devDraft.get(uid) || { ...store.data.presence };
  devDraft.set(uid, d);
  const e = embed('Status e atividade', 'Status de presença e atividade são conceitos diferentes. Edite o rascunho e clique em **Salvar**.').addFields(
    { name: 'Status', value: STATUS_OPTS.find((x) => x[0] === d.status)?.[1] || d.status, inline: true },
    { name: 'Atividade', value: d.type ? `${TYPE_OPTS.find((x) => x[0] === d.type)?.[1]}: ${d.name || '—'}` : 'Nenhuma', inline: true },
    { name: 'URL (Streaming)', value: d.url || '—' },
    { name: 'Observação', value: 'Streaming não garante a bolinha roxa; o Discord controla esse indicador.' },
  );
  return {
    embeds: [e], content: '',
    components: [
      row(sel('cx:d:sts', 'Status', STATUS_OPTS.map(([v, l]) => ({ label: l, value: v, default: d.status === v })))),
      row(sel('cx:d:stt', 'Tipo de atividade', TYPE_OPTS.map(([v, l]) => ({ label: l, value: v, default: (d.type || 'none') === v })))),
      row(btn('cx:d:stn', 'Definir nome/URL'), btn('cx:d:stsave', 'Salvar', ButtonStyle.Success)),
      row(btn('cx:d:streset', 'Restaurar padrão'), btn('cx:d:id', 'Voltar')),
    ],
  };
}
function devLicenses() {
  const list = Object.values(store.data.licenses).sort((a, b) => b.createdAt - a.createdAt).slice(0, 12);
  const lines = list.map((l) => `\`${l.publicId}\` ${PLANS[l.plan].label} — ${licStatus(l)} — ${ownerOf(l) ? `<@${ownerOf(l)}>` : 'não resgatada'}`);
  const e = embed('Gestão de licenças', lines.length ? lines.join('\n') : 'Nenhuma licença criada ainda.');
  return { embeds: [e], components: [row(btn('cx:d:lcn', 'Criar licença', ButtonStyle.Primary), btn('cx:d:lcr', 'Revogar'), btn('cx:d:lcu', 'Remover dono')), row(btn('cx:d:home', 'Voltar'))], content: '' };
}
function devConfig() {
  const c = store.data.config;
  const e = embed('Configurações globais').addFields(
    { name: 'Licença obrigatória', value: yn(c.licenseRequired), inline: true },
    { name: 'Modo manutenção', value: `${yn(c.maintenance)} (bloqueia novas clonagens)`, inline: true },
  );
  return { embeds: [e], components: [row(btn('cx:d:cgl', `Licença obrigatória: ${yn(c.licenseRequired)}`), btn('cx:d:cgm', `Manutenção: ${yn(c.maintenance)}`), btn('cx:d:home', 'Voltar'))], content: '' };
}
function devLogs() {
  const a = store.data.audit.slice(-12).reverse().map((x) => `<t:${Math.floor(x.t / 1000)}:R> <@${x.actorId}> \`${x.action}\` ${trunc(x.detail, 80)}`);
  const ops = Object.entries(store.data.ops).sort((x, y) => y[1].t - x[1].t).slice(0, 6).map(([id, o]) => `\`${id.slice(0, 8)}\` ${o.state} — ${o.mode}/${o.source} (${o.ok} ok, ${o.fail} falhas)`);
  const e = embed('Histórico e logs').addFields({ name: 'Ações administrativas', value: trunc(a.join('\n') || 'Sem registros.', 1000) }, { name: 'Últimas operações', value: trunc(ops.join('\n') || 'Sem operações.', 1000) });
  return { embeds: [e], components: [row(btn('cx:d:lg', 'Atualizar'), btn('cx:d:home', 'Voltar'))], content: '' };
}

function applyPresence() {
  const p = store.data.presence;
  const activities = p.type ? [{ name: p.name || 'Frio CloneX', type: ActivityType[p.type], ...(p.type === 'Streaming' && p.url ? { url: p.url } : {}) }] : [];
  client.user.setPresence({ status: p.status, activities });
}
const critModal = (what) => modal(`cx:d:crit:${what}`, 'Ação crítica', [{ id: 't', label: 'Digite CONFIRMAR para prosseguir', ph: 'CONFIRMAR', max: 20 }]);

async function devFlow(i, action, arg) {
  if (!isDev(i.user.id)) return i.reply({ content: 'Acesso restrito aos developers autorizados.', flags: EPH });
  const uid = i.user.id; const D = store.data;
  const done = async (payload) => { await i.deferUpdate(); return i.editReply(payload); };
  switch (action) {
    case 'home': return i.update(devHome());
    case 'close': return i.update({ content: 'Developer Center fechado.', embeds: [], components: [] });
    case 'ov': return i.update(devOverview());
    case 'lg': return i.update(devLogs());
    case 'id': return i.update(devIdentity());
    case 'idn': return i.showModal(modal('cx:d:idnm', 'Alterar nome do bot', [{ id: 'v', label: 'Novo nome (2–32 caracteres)', max: 32 }]));
    case 'idnm': {
      const v = field(i, 'v');
      if (v.length < 2) return i.reply({ content: 'Nome muito curto.', flags: EPH });
      const old = client.user.username;
      try { await client.user.setUsername(v); } catch (e) { return i.reply({ content: `Falha: ${userMsg(e)}`, flags: EPH }); }
      store.audit(uid, 'bot.nome', `${old} → ${v}`);
      return done(devVisual());
    }
    case 'idv': return i.update(devVisual());
    case 'idb': return i.showModal(modal('cx:d:idbm', 'Alterar banner do bot', [{ id: 'v', label: 'URL da imagem (https)', max: 300 }]));
    case 'idbm': {
      const url = cleanHttpUrl(field(i, 'v'));
      if (!url) return i.reply({ content: 'URL inválida.', flags: EPH });
      if (typeof client.user.setBanner !== 'function') return i.reply({ content: 'Esta versão do discord.js não suporta alterar o banner do bot.', flags: EPH });
      try { await client.user.setBanner(url); } catch (e) { return i.reply({ content: `Falha: ${userMsg(e)}`, flags: EPH }); }
      store.audit(uid, 'bot.banner', url);
      return done(devVisual());
    }
    case 'ida': return i.showModal(modal('cx:d:idam', 'Alterar avatar', [{ id: 'v', label: 'URL da imagem (https)', max: 300 }]));
    case 'idam': {
      const url = cleanHttpUrl(field(i, 'v'));
      if (!url) return i.reply({ content: 'URL inválida.', flags: EPH });
      try { await client.user.setAvatar(url); } catch (e) { return i.reply({ content: `Falha: ${userMsg(e)}`, flags: EPH }); }
      store.audit(uid, 'bot.avatar', url);
      return done(devVisual());
    }
    case 'pf': return i.update(devProfile());
    case 'pfe': return i.showModal(modal('cx:d:pfem', 'Visual do perfil público', [
      { id: 'phrase', label: 'Frase (máx. 80)', value: D.profile.phrase, max: 80 },
      { id: 'thumb', label: 'URL da thumbnail (opcional)', value: D.profile.thumbnailUrl, required: false, max: 300 },
      { id: 'banner', label: 'URL do banner da faixa (opcional)', value: D.profile.bannerUrl, required: false, max: 300 },
    ]));
    case 'pfem': {
      const thumb = field(i, 'thumb'); const banner = field(i, 'banner');
      const tu = thumb ? cleanHttpUrl(thumb) : ''; const bu = banner ? cleanHttpUrl(banner) : '';
      if ((thumb && !tu) || (banner && !bu)) return i.reply({ content: 'URL de thumbnail ou banner inválida.', flags: EPH });
      const old = `${D.profile.phrase} | ${D.profile.thumbnailUrl} | ${D.profile.bannerUrl}`;
      D.profile.phrase = field(i, 'phrase'); D.profile.thumbnailUrl = tu || ''; D.profile.bannerUrl = bu || '';
      store.audit(uid, 'perfil.editar', `${trunc(old, 120)} → ${trunc(`${D.profile.phrase} | ${D.profile.thumbnailUrl} | ${D.profile.bannerUrl}`, 120)}`);
      return done(devProfile());
    }
    case 'pfa': return i.showModal(modal('cx:d:pfam', 'Ajustar contador', [
      { id: 'v', label: 'Ajuste manual (inteiro, pode ser negativo)', value: String(D.profile.manualAdjust), max: 12 },
      { id: 'why', label: 'Motivo (fica no histórico)', max: 150 },
    ]));
    case 'pfam': {
      const v = Number(field(i, 'v'));
      if (!Number.isInteger(v)) return i.reply({ content: 'Valor inválido.', flags: EPH });
      const old = D.profile.manualAdjust; D.profile.manualAdjust = v;
      store.audit(uid, 'perfil.ajuste', `${old} → ${v} | ${field(i, 'why')}`);
      return done(devProfile());
    }
    case 'pft': D.profile.visible = !D.profile.visible; store.audit(uid, 'perfil.exibicao', yn(D.profile.visible)); return i.update(devProfile());
    case 'pfp': { await i.deferReply({ flags: EPH }); return i.editReply(await renderProfile()); }
    case 'pfr': return i.showModal(critModal('restore'));
    case 'pfh': return i.update(devProfileHistory());
    case 'pfc': return i.showModal(critModal('counter'));
    case 'st': return i.update(devStatus(uid));
    case 'sts': { devStatus(uid); devDraft.get(uid).status = i.values[0]; return i.update(devStatus(uid)); }
    case 'stt': { const d = devDraft.get(uid) || { ...D.presence }; d.type = i.values[0] === 'none' ? null : i.values[0]; devDraft.set(uid, d); return i.update(devStatus(uid)); }
    case 'stn': { const d = devDraft.get(uid) || D.presence; return i.showModal(modal('cx:d:stnm', 'Nome e URL da atividade', [
      { id: 'name', label: 'Nome da atividade (máx. 100)', value: d.name, required: false, max: 100 },
      { id: 'url', label: 'URL de transmissão (Twitch/YouTube)', value: d.url, required: false, max: 300 },
    ])); }
    case 'stnm': { const d = devDraft.get(uid) || { ...D.presence }; d.name = field(i, 'name'); d.url = field(i, 'url'); devDraft.set(uid, d); return done(devStatus(uid)); }
    case 'stsave': {
      const d = devDraft.get(uid) || { ...D.presence };
      if (d.type && !d.name) return i.reply({ content: 'Defina o nome da atividade.', flags: EPH });
      if (d.type === 'Streaming' && !isStreamUrl(d.url)) return i.reply({ content: 'Streaming exige uma URL https válida do Twitch ou YouTube.', flags: EPH });
      const old = JSON.stringify(D.presence);
      D.presence = { status: d.status, type: d.type, name: d.name || '', url: d.type === 'Streaming' ? d.url : '' };
      applyPresence(); store.audit(uid, 'presenca.salvar', `${old} → ${JSON.stringify(D.presence)}`);
      return i.update(devStatus(uid));
    }
    case 'streset': {
      devDraft.set(uid, { status: 'online', type: null, name: '', url: '' });
      D.presence = { status: 'online', type: null, name: '', url: '' }; applyPresence(); store.audit(uid, 'presenca.restaurar');
      return i.update(devStatus(uid));
    }
    case 'lc': return i.update(devLicenses());
    case 'lcn': return i.showModal(modal('cx:d:lcnm', 'Criar licença', [
      { id: 'plan', label: `Plano (${Object.keys(PLANS).join(' / ')})`, max: 20 },
      { id: 'days', label: 'Dias de validade (0 = sem expiração)', value: '30', max: 5 },
    ]));
    case 'lcnm': {
      const plan = field(i, 'plan').toLowerCase(); const days = Number(field(i, 'days'));
      if (!PLANS[plan] || !Number.isInteger(days) || days < 0) return i.reply({ content: 'Plano ou dias inválidos.', flags: EPH });
      const { key, publicId } = createLicense(store, { plan, days, actorId: uid });
      await i.deferUpdate(); await i.editReply(devLicenses());
      return i.followUp({ content: `Licença **${publicId}** criada. Chave (aparece só agora, guarde com segurança):\n\`${key}\``, flags: EPH });
    }
    case 'lcr': return i.showModal(modal('cx:d:lcrm', 'Revogar licença', [{ id: 'id', label: 'ID público (CX-XXXXXXXX)', max: 20 }]));
    case 'lcrm': {
      const lic = findLicenseByPublicId(store, field(i, 'id'));
      if (!lic) return i.reply({ content: 'Licença não encontrada.', flags: EPH });
      lic.revoked = true; lic.events.push({ t: Date.now(), type: 'revogada', by: uid }); store.audit(uid, 'licenca.revogar', lic.publicId);
      return done(devLicenses());
    }
    case 'lcu': return i.showModal(modal('cx:d:lcum', 'Remover dono da licença', [{ id: 'id', label: 'ID público (CX-XXXXXXXX)', max: 20 }]));
    case 'lcum': {
      const lic = findLicenseByPublicId(store, field(i, 'id'));
      if (!lic) return i.reply({ content: 'Licença não encontrada.', flags: EPH });
      const old = ownerOf(lic); lic.ownerId = null; lic.boundBy = null; lic.events.push({ t: Date.now(), type: 'dono_removido', by: uid });
      store.audit(uid, 'licenca.remover_dono', `${lic.publicId} (era ${old || 'ninguém'})`);
      return done(devLicenses());
    }
    case 'cg': return i.update(devConfig());
    case 'cgl':
      if (D.config.licenseRequired) return i.showModal(critModal('nolic'));
      D.config.licenseRequired = true; store.audit(uid, 'config.licenca', 'obrigatória: sim'); return i.update(devConfig());
    case 'cgm':
      if (!D.config.maintenance) return i.showModal(critModal('maint'));
      D.config.maintenance = false; store.audit(uid, 'config.manutencao', 'não'); return i.update(devConfig());
    case 'crit': {
      if (field(i, 't').toUpperCase() !== 'CONFIRMAR') return i.reply({ content: 'Confirmação incorreta. Nada foi alterado.', flags: EPH });
      if (arg === 'restore') {
        const old = JSON.stringify({ ...D.profile });
        Object.assign(D.profile, { thumbnailUrl: '', bannerUrl: '', phrase: 'Transformando servidores. Simplificando comunidades.', manualAdjust: 0, visible: true });
        store.audit(uid, 'perfil.restaurar', trunc(old, 200)); return done(devProfile());
      }
      if (arg === 'counter') {
        const old = D.profile.manualAdjust; D.profile.manualAdjust = 0;
        store.audit(uid, 'perfil.restaurar_contador', `ajuste ${old} → 0 (verificado: ${D.profile.verified})`); return done(devProfile());
      }
      if (arg === 'nolic') { D.config.licenseRequired = false; store.audit(uid, 'config.licenca', 'obrigatória: não'); return done(devConfig()); }
      if (arg === 'maint') { D.config.maintenance = true; store.audit(uid, 'config.manutencao', 'sim'); return done(devConfig()); }
      return undefined;
    }
    default: return undefined;
  }
}

/* ----------------------------- painel público, menu do usuário, ajuda e config ----------------------------- */
const isGuildAdmin = (member, g) => isDev(member.id) || g.ownerId === member.id || member.permissions.has(PF.Administrator);

const PANEL_DEFAULT = {
  title: 'Frio CloneX',
  description: 'O sistema inteligente de clonagem de servidores.\n\n**O que ele faz**\nLê a estrutura de um servidor (cargos, categorias, canais, permissões e emojis), mostra uma **prévia** do resultado e só altera o destino depois da sua **confirmação**.\n\n**Como começar**\nClique em **Menu do usuário** para resgatar sua key, ver como usar e clonar um servidor.',
  buttonLabel: 'Menu do usuário',
};

/** Mensagem pública (a que é postada no canal): explicação + botão "Menu do usuário" + links de compra e suporte. */
function publicPanelPayload(g) {
  const cfg = store.guild(g.id); const p = cfg.panel || {};
  const e = embed(p.title || PANEL_DEFAULT.title, p.description || PANEL_DEFAULT.description);
  if (p.bannerUrl) e.setImage(p.bannerUrl);
  if (p.thumbUrl) e.setThumbnail(p.thumbUrl);
  const comps = [btn('cx:p:menu', p.buttonLabel || PANEL_DEFAULT.buttonLabel, ButtonStyle.Primary, false, EMOJI.clone)];
  if (cfg.purchaseUrl) comps.push(linkBtn('Comprar licença', cfg.purchaseUrl));
  if (cfg.supportUrl) comps.push(linkBtn('Suporte', cfg.supportUrl));
  return { embeds: [e], components: [row(...comps)], content: '' };
}

async function postPublicPanel(g, ch) {
  const cfg = store.guild(g.id);
  const payload = publicPanelPayload(g);
  if (cfg.panelRef && cfg.panelRef.channelId === ch.id) {
    try { const m = await ch.messages.fetch(cfg.panelRef.messageId); await m.edit(payload); return { mode: 'atualizado' }; } catch { /* mensagem sumiu: posta uma nova */ }
  }
  const m = await ch.send(payload);
  const old = cfg.panelRef;
  cfg.panelRef = { channelId: ch.id, messageId: m.id };
  store.save();
  return { mode: 'postado', old };
}

function licenseSummary(lic) {
  const plan = PLANS[lic.plan];
  return `${lic.publicId} — plano ${plan.label} (${licStatus(lic)})\nValidade: ${lic.expiresAt ? fmtDate(lic.expiresAt) : 'sem expiração'}\nUso no mês: ${usageThisMonth(lic)} / ${Number.isFinite(plan.perMonth) ? plan.perMonth : 'ilimitado'}`;
}
/** Sem licença, o botão vira link para o canal de compra (se configurado). */
const gate = (label, id, ok, url, emoji = '') => (!ok && url ? linkBtn(label, url) : btn(id, label, ButtonStyle.Secondary, false, emoji));

function renderUserMenu(g, user, note = '') {
  const cfg = store.guild(g.id);
  const has = userHasAccess(store, user.id);
  const lic = userLicense(store, user.id);
  const e = embed('Menu do usuário', note || 'Escolha uma ação.')
    .addFields({ name: 'Sua licença', value: lic ? licenseSummary(lic) : 'Você ainda não tem uma licença. Resgate uma key ou adquira uma no canal de compra.' });
  if (!has) e.addFields({ name: 'Acesso', value: 'Sem licença ativa, só **Resgatar Key** e **Como Usar** funcionam. Os outros botões levam ao canal de compra.' });
  const rows = [
    row(btn('cx:m:key', 'Resgatar Key', ButtonStyle.Primary, false, EMOJI.key), btn('cx:m:how', 'Como Usar'), gate('Clonar Servidor', 'cx:m:clone', has, cfg.purchaseUrl, EMOJI.clone)),
    row(gate('Configurações', 'cx:m:cfg', has, cfg.purchaseUrl), gate('Transferir Posse', 'cx:m:xfer', has, cfg.purchaseUrl)),
  ];
  const links = [];
  if (cfg.purchaseUrl) links.push(linkBtn('Comprar licença', cfg.purchaseUrl));
  if (cfg.supportUrl) links.push(linkBtn('Suporte', cfg.supportUrl));
  if (links.length) rows.push(row(...links));
  return { embeds: [e], components: rows, content: '' };
}

function renderHowTo(g, fromMenu) {
  const e = embed('Como usar o Frio CloneX', 'Clone cargos, categorias, canais, permissões e emojis com prévia e confirmação. Nada é alterado antes do seu OK.')
    .addFields(
      { name: '1. Resgate sua key', value: PREFIX_ON ? 'Clique em **Resgatar Key** no Menu do usuário, ou envie `+resgatar` / `!resgatar` no chat. A mensagem com a key é apagada na hora.' : 'Clique em **Resgatar Key** no Menu do usuário.' },
      { name: '2. Instale o bot nos dois servidores', value: 'O Frio CloneX precisa estar no servidor **A (origem)** e no **B (destino)**, e você precisa ser administrador (ou gerente) neles.' },
      { name: '3. Clonar Servidor', value: 'Informe os IDs de A e B, escolha o modo e gere a prévia.\n**Full**: cria tudo. **Smart**: compara e só cria o que falta. **Seletivo**: você escolhe as categorias.' },
      { name: '4. Prévia e confirmação', value: 'Você vê o que será criado, preservado, alterado ou não clonado. A clonagem só começa depois que você digita CONFIRMAR, e no fim você recebe um relatório.' },
      { name: 'Transferir Posse', value: 'No Menu do usuário, **Transferir Posse** passa a sua licença para outra pessoa e a remove da sua conta.' },
      { name: 'Comandos', value: '`/clonex ajuda` · `/clonex config` (administradores) · `/clonex call` (voz) · `/clonex dev` (restrito)' },
    );
  const comps = fromMenu
    ? [btn('cx:m:back', 'Voltar'), btn('cx:m:about', 'Sobre o bot')]
    : [btn('cx:m:menu', 'Menu do usuário', ButtonStyle.Primary, false, EMOJI.clone), btn('cx:m:about', 'Sobre o bot')];
  const sup = store.guild(g.id).supportUrl;
  if (sup) comps.push(linkBtn('Suporte', sup));
  return { embeds: [e], components: [row(...comps)], content: '' };
}

function renderUserSettings(user) {
  const lic = userLicense(store, user.id);
  const e = embed('Configurações da licença');
  if (!lic) e.setDescription('Você não possui uma licença.');
  else {
    const plan = PLANS[lic.plan];
    const res = (lic.events || []).find((x) => x.type === 'resgatada');
    const ev = (lic.events || []).filter((x) => ['resgatada', 'transferida', 'uso'].includes(x.type)).slice(-5).reverse()
      .map((x) => `<t:${Math.floor(x.t / 1000)}:R> — ${x.type}${x.type === 'transferida' ? ` para <@${x.to}>` : ''}`);
    e.addFields(
      { name: 'Licença', value: licenseSummary(lic) },
      { name: 'Recursos do plano', value: `Modos: ${plan.modes.join(', ')}\nBot na origem: ${yn(plan.botSource)} | Emojis: ${yn(plan.emojis)}` },
      { name: 'Resgatada em', value: res ? fmtDate(res.t) : '—', inline: true },
      { name: 'Últimos eventos', value: ev.join('\n') || '—' },
    );
  }
  return { embeds: [e], components: [row(btn('cx:m:back', 'Voltar'))], content: '' };
}

const pendingTransfer = new Map();
function renderTransferPick(user) {
  const lic = activeLicense(store, user.id);
  const e = embed('Transferir posse da licença', `Escolha quem vai receber a licença **${lic.publicId}**. Ela sai da sua conta e passa para a pessoa escolhida.`);
  return {
    embeds: [e], content: '',
    components: [row(new UserSelectMenuBuilder().setCustomId('cx:m:xfersel').setPlaceholder('Escolher usuário').setMinValues(1).setMaxValues(1)), row(btn('cx:m:xferno', 'Cancelar'))],
  };
}
function renderTransferConfirm(user, toId) {
  const lic = activeLicense(store, user.id);
  const e = embed('Confirmar transferência', `Transferir a licença **${lic.publicId}** para <@${toId}>?\nVocê **perde** o acesso assim que confirmar.`);
  return { embeds: [e], content: '', components: [row(btn('cx:m:xferok', 'Confirmar transferência', ButtonStyle.Danger), btn('cx:m:xferno', 'Cancelar'))] };
}

function redeem(userId, key) {
  if (tooManyAttempts(userId)) return { ok: false, reason: 'Muitas tentativas. Aguarde alguns minutos.' };
  const r = activateLicense(store, key, userId);
  return r.ok ? { ok: true, lic: r.lic, already: !!r.already } : { ok: false, reason: r.reason };
}

async function panelFlow(i, action) {
  if (action === 'menu' && i.guild) return i.reply({ ...renderUserMenu(i.guild, i.user), flags: EPH });
  return undefined;
}

async function menuFlow(i, action, arg) {
  const g = i.guild;
  if (!g) return undefined;
  const cfg = store.guild(g.id);
  if (['clone', 'cfg', 'xfer', 'xfersel', 'xferok'].includes(action) && !userHasAccess(store, i.user.id)) {
    return i.reply({ content: `Você precisa de uma licença para isso. Só **Resgatar Key** e **Como Usar** estão liberados.${cfg.purchaseUrl ? `\nCompre em ${cfg.purchaseUrl}` : '\nO canal de compra ainda não foi configurado; procure o suporte.'}`, flags: EPH });
  }
  switch (action) {
    case 'menu': case 'back': return i.update(renderUserMenu(g, i.user));
    case 'how': return i.update(renderHowTo(g, true));
    case 'about': {
      await i.deferReply({ flags: EPH });
      if (!store.data.profile.visible) return i.editReply({ content: 'O perfil público está desativado no momento.' });
      return i.editReply(await renderProfile());
    }
    case 'key':
      return i.showModal(modal('cx:m:keym', 'Resgatar key', [{ id: 'key', label: 'Sua key de licença', ph: 'CX-XXXXXXXX-XXXXXXXX-XXXXXXXX-XXXXXXXX', max: 60 }]));
    case 'keym': {
      const r = redeem(i.user.id, field(i, 'key'));
      const note = r.ok ? `Licença **${r.lic.publicId}** ${r.already ? 'já estava ativa na sua conta' : 'ativada na sua conta'} (plano ${PLANS[r.lic.plan].label}).` : r.reason;
      await i.deferUpdate();
      return i.editReply(renderUserMenu(g, i.user, note));
    }
    case 'clone': {
      await i.deferUpdate();
      const s = newSession(i); await refreshChecks(s);
      return i.editReply(renderMain(s));
    }
    case 'cfg': return i.update(renderUserSettings(i.user));
    case 'xfer':
      if (!activeLicense(store, i.user.id)) return i.reply({ content: 'Você não possui uma licença ativa para transferir.', flags: EPH });
      return i.update(renderTransferPick(i.user));
    case 'xfersel': {
      const toId = i.values[0];
      if (toId === i.user.id) return i.reply({ content: 'Escolha outra pessoa.', flags: EPH });
      if (i.users?.get?.(toId)?.bot) return i.reply({ content: 'Bots não podem receber licenças.', flags: EPH });
      if (!activeLicense(store, i.user.id)) return i.reply({ content: 'Você não possui uma licença ativa para transferir.', flags: EPH });
      pendingTransfer.set(i.user.id, { toId, exp: Date.now() + 5 * 60e3 });
      return i.update(renderTransferConfirm(i.user, toId));
    }
    case 'xferok': {
      const p = pendingTransfer.get(i.user.id);
      if (!p || Date.now() > p.exp) return i.update(renderUserMenu(g, i.user, 'A transferência expirou. Tente novamente.'));
      pendingTransfer.delete(i.user.id);
      const r = transferLicense(store, i.user.id, p.toId);
      if (!r.ok) return i.update(renderUserMenu(g, i.user, r.reason));
      client.users.fetch(p.toId).then((u) => u.send(`Você recebeu a licença **${r.lic.publicId}** do Frio CloneX, transferida por <@${i.user.id}>.`)).catch(() => {});
      return i.update(renderUserMenu(g, i.user, `Licença **${r.lic.publicId}** transferida para <@${p.toId}>. Ela foi removida da sua conta.`));
    }
    case 'xferno': pendingTransfer.delete(i.user.id); return i.update(renderUserMenu(g, i.user));
    default: return undefined;
  }
}

/** +resgatar / !resgatar: apaga a key do chat assim que recebida e confirma a ativação. Qualquer pessoa pode resgatar. */
async function onMessage(m) {
  if (m.author.bot || !m.guild || !m.content) return;
  const mt = m.content.trim().match(/^[+!]\s*resgatar(?:\s+key)?(?:\s+(\S+))?\s*$/i);
  if (!mt) return;
  const say = (text) => m.channel.send({ content: text, allowedMentions: { users: [m.author.id] } }).catch(() => null);
  const del = async (msg) => { try { await msg.delete(); return true; } catch { return false; } };
  let key = mt[1]; let keyMsg = m; let prompt = null;
  if (!key) {
    prompt = await say(`<@${m.author.id}> envie sua key agora neste canal (60 segundos). Ela será apagada em seguida.`);
    const col = await m.channel.awaitMessages({ filter: (x) => x.author.id === m.author.id, max: 1, time: 60000 }).catch(() => null);
    keyMsg = col?.first();
    if (!keyMsg) { if (prompt) await del(prompt); await say(`<@${m.author.id}> tempo esgotado. Use +resgatar de novo.`); return; }
    key = keyMsg.content.trim();
  }
  const deleted = await del(keyMsg); // apaga a key do chat ANTES de qualquer processamento
  if (keyMsg !== m) await del(m);
  if (prompt) await del(prompt);
  const r = redeem(m.author.id, key);
  let text = r.ok ? `<@${m.author.id}> licença **${r.lic.publicId}** ${r.already ? 'já estava ativa na sua conta' : 'ativada na sua conta'} (plano ${PLANS[r.lic.plan].label}).` : `<@${m.author.id}> ${r.reason}`;
  if (!deleted) text += '\nAtenção: não consegui apagar sua mensagem (falta a permissão Gerenciar Mensagens). Apague-a manualmente.';
  await say(text);
}

/* ----------------------------- /clonex config ----------------------------- */
function renderGuildConfig(g, note = '') {
  const cfg = store.guild(g.id);
  const roles = cfg.voiceModRoleIds || [];
  const p = g.members.me.permissions;
  const yesno = (f) => yn(p.has(f));
  const ref = cfg.panelRef;
  const e = embed('Configurações do servidor', note || null).addFields(
    { name: 'Painel público', value: ref ? `Postado em <#${ref.channelId}> — [abrir mensagem](https://discord.com/channels/${g.id}/${ref.channelId}/${ref.messageId})` : 'Ainda não postado. Use "Configurar painel público" e depois "Postar painel".' },
    { name: 'Canal de compra', value: trunc(cfg.purchaseUrl || 'Não configurado', 300), inline: true },
    { name: 'Suporte', value: trunc(cfg.supportUrl || 'Não configurado', 300), inline: true },
    { name: 'Moderadores da central de voz', value: roles.length ? roles.map((r) => `<@&${r}>`).join(' ') : 'Somente administradores' },
    { name: 'Permissões do bot neste servidor', value: [
      `Gerenciar Cargos: ${yesno(PF.ManageRoles)}`, `Gerenciar Canais: ${yesno(PF.ManageChannels)}`, `Gerenciar Servidor: ${yesno(PF.ManageGuild)}`,
      `Gerenciar Expressões (emojis): ${yesno(exprPerm)}`, `Gerenciar Mensagens (resgate de key): ${yesno(PF.ManageMessages)}`,
      `Enviar Mensagens / Incorporar Links (painel): ${yesno(PF.SendMessages)} / ${yesno(PF.EmbedLinks)}`,
      `Conectar / Falar (voz): ${yesno(PF.Connect)} / ${yesno(PF.Speak)}`,
    ].join('\n') },
  );
  const rs = new RoleSelectMenuBuilder().setCustomId('cx:c:roles').setPlaceholder('Cargos moderadores (voz)').setMinValues(0).setMaxValues(10);
  if (roles.length) rs.setDefaultRoles(...roles);
  return {
    embeds: [e], content: '',
    components: [
      row(rs),
      row(btn('cx:c:panel', 'Configurar painel público', ButtonStyle.Primary), btn('cx:c:post', 'Postar painel', ButtonStyle.Success), btn('cx:c:links', 'Compra e suporte')),
      row(btn('cx:c:ref', 'Atualizar diagnóstico')),
    ],
  };
}

function renderPanelConfig(g, note = '') {
  const cfg = store.guild(g.id);
  const prev = publicPanelPayload(g);
  const ref = cfg.panelRef;
  const info = embed('Painel público — prévia acima', note || 'Esta é a prévia do painel que vai para o canal. Edite o texto e as imagens e depois poste.')
    .addFields(
      { name: 'Postado em', value: ref ? `<#${ref.channelId}>` : 'Ainda não postado', inline: true },
      { name: 'Botões de compra e suporte', value: `Compra: ${cfg.purchaseUrl ? 'configurado' : 'não configurado'} | Suporte: ${cfg.supportUrl ? 'configurado' : 'não configurado'}`, inline: true },
    );
  return {
    embeds: [...prev.embeds, info], content: '',
    components: [row(btn('cx:c:pedit', 'Editar painel', ButtonStyle.Primary), btn('cx:c:post', 'Postar painel', ButtonStyle.Success), btn('cx:c:back', 'Voltar'))],
  };
}

function renderPostPick(note = '') {
  const e = embed('Postar painel público', note || 'Escolha o canal onde o painel será postado. Se o painel já estiver postado nesse mesmo canal, ele é atualizado em vez de duplicado.');
  const cs = new ChannelSelectMenuBuilder().setCustomId('cx:c:postsel').setPlaceholder('Escolher canal de texto')
    .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setMinValues(1).setMaxValues(1);
  return { embeds: [e], components: [row(cs), row(btn('cx:c:back', 'Voltar'))], content: '' };
}

async function configFlow(i, action) {
  const g = i.guild;
  if (!g) return undefined;
  if (!isGuildAdmin(i.member, g)) return i.reply({ content: 'Somente administradores do servidor.', flags: EPH });
  const cfg = store.guild(g.id);
  switch (action) {
    case 'roles': {
      const old = cfg.voiceModRoleIds || [];
      cfg.voiceModRoleIds = i.values;
      store.audit(i.user.id, 'config.moderadores', `guild=${g.id} ${old.length}→${i.values.length} cargos`);
      store.save();
      return i.update(renderGuildConfig(g));
    }
    case 'ref': case 'back': return i.update(renderGuildConfig(g));
    case 'panel': return i.update(renderPanelConfig(g));
    case 'pedit': {
      const p = cfg.panel || {};
      return i.showModal(modal('cx:c:peditm', 'Editar painel público', [
        { id: 'title', label: 'Título', value: p.title || PANEL_DEFAULT.title, max: 80 },
        { id: 'desc', label: 'Explicação do painel', value: p.description || PANEL_DEFAULT.description, long: true, max: 2000 },
        { id: 'banner', label: 'URL do banner (opcional)', value: p.bannerUrl, required: false, max: 300 },
        { id: 'thumb', label: 'URL da thumbnail (opcional)', value: p.thumbUrl, required: false, max: 300 },
        { id: 'btn', label: 'Texto do botão (padrão: Menu do usuário)', value: p.buttonLabel, required: false, max: 30 },
      ]));
    }
    case 'peditm': {
      const banner = field(i, 'banner'); const thumb = field(i, 'thumb');
      const bu = banner ? cleanHttpUrl(banner) : ''; const tu = thumb ? cleanHttpUrl(thumb) : '';
      if ((banner && !bu) || (thumb && !tu)) return i.reply({ content: 'URL de banner ou thumbnail inválida.', flags: EPH });
      const old = JSON.stringify(cfg.panel || {});
      cfg.panel = { title: field(i, 'title'), description: field(i, 'desc'), bannerUrl: bu || '', thumbUrl: tu || '', buttonLabel: field(i, 'btn') };
      store.audit(i.user.id, 'config.painel', `guild=${g.id} ${trunc(old, 100)} → ${trunc(JSON.stringify(cfg.panel), 100)}`);
      store.save();
      await i.deferUpdate();
      return i.editReply(renderPanelConfig(g, 'Painel salvo. Use "Postar painel" para publicar ou atualizar a mensagem no canal.'));
    }
    case 'post': return i.update(renderPostPick());
    case 'postsel': {
      const ch = g.channels.cache.get(i.values[0]);
      if (!ch) return i.update(renderPostPick('Canal não encontrado.'));
      if (!ch.permissionsFor(g.members.me)?.has([PF.ViewChannel, PF.SendMessages, PF.EmbedLinks])) {
        return i.update(renderPostPick(`O bot precisa de Ver Canal, Enviar Mensagens e Incorporar Links em <#${ch.id}>.`));
      }
      await i.deferUpdate();
      let r;
      try { r = await postPublicPanel(g, ch); } catch (e) { return i.editReply(renderPostPick(`Falha ao postar: ${userMsg(e)}`)); }
      store.audit(i.user.id, 'config.postar_painel', `guild=${g.id} canal=${ch.id} ${r.mode}`);
      return i.editReply(renderPanelConfig(g, `Painel ${r.mode} em <#${ch.id}>.${r.old && r.old.channelId !== ch.id ? ` O painel anterior em <#${r.old.channelId}> continua lá.` : ''}`));
    }
    case 'links':
      return i.showModal(modal('cx:c:linksm', 'Compra e suporte', [
        { id: 'buy', label: 'Canal de compra (link, menção ou ID)', value: cfg.purchaseUrl, required: false, max: 300, ph: 'ID do canal, #canal ou link' },
        { id: 'sup', label: 'Suporte (link, menção ou ID)', value: cfg.supportUrl, required: false, max: 300, ph: 'https://discord.gg/... ou ID do canal' },
      ]));
    case 'linksm': {
      const buy = resolveLink(field(i, 'buy'), g.id); const sup = resolveLink(field(i, 'sup'), g.id);
      if (buy === null || sup === null) return i.reply({ content: 'Link inválido. Use um link https, a menção do canal ou o ID do canal.', flags: EPH });
      const old = `${cfg.purchaseUrl} | ${cfg.supportUrl}`;
      cfg.purchaseUrl = buy; cfg.supportUrl = sup;
      store.audit(i.user.id, 'config.links', `guild=${g.id} ${trunc(old, 120)} → ${trunc(`${buy} | ${sup}`, 120)}`);
      store.save();
      await i.deferUpdate();
      return i.editReply(renderGuildConfig(g, 'Links salvos. Use "Postar painel" para atualizar os botões do painel já postado.'));
    }
    default: return i.update(renderGuildConfig(g));
  }
}

/* ----------------------------- comandos ----------------------------- */
const COMMAND = new SlashCommandBuilder().setName('clonex').setDescription('Frio CloneX').setDMPermission(false)
  .addSubcommand((s) => s.setName('ajuda').setDescription('Como usar o Frio CloneX'))
  .addSubcommand((s) => s.setName('config').setDescription('Configurações do servidor (administradores)'))
  .addSubcommand((s) => s.setName('call').setDescription('Central de voz do bot'))
  .addSubcommand((s) => s.setName('dev').setDescription('Developer Center (restrito)'));

async function onCommand(i) {
  if (i.commandName !== 'clonex') return undefined;
  const sub = i.options.getSubcommand();
  if (!i.guild) return i.reply({ content: 'Use este comando em um servidor.', flags: EPH });
  if (sub === 'ajuda') return i.reply({ ...renderHowTo(i.guild, false), flags: EPH });
  if (sub === 'config') {
    if (!isGuildAdmin(i.member, i.guild)) return i.reply({ content: 'Somente administradores do servidor.', flags: EPH });
    return i.reply({ ...renderGuildConfig(i.guild), flags: EPH });
  }
  if (sub === 'call') {
    if (!canVoice(i.member, i.guild)) return i.reply({ content: 'Você não tem permissão para usar a central de voz deste servidor.', flags: EPH });
    return i.reply({ ...renderVoice(i.guild, i.member), flags: EPH });
  }
  if (sub === 'dev') {
    if (!isDev(i.user.id)) return i.reply({ content: 'Acesso restrito aos developers autorizados.', flags: EPH });
    store.audit(i.user.id, 'dev.abrir', `guild=${i.guildId}`);
    return i.reply({ ...devHome(), flags: EPH });
  }
  return undefined;
}

async function onComponent(i) {
  const [ns, area, action, a1, a2] = i.customId.split(':');
  if (ns !== 'cx') return undefined;
  if (area === 's') return sessionFlow(i, action, a1, a2);
  if (area === 'o') return opFlow(i, action, a1);
  if (area === 'v') return voiceFlow(i, action);
  if (area === 'p') return panelFlow(i, action);
  if (area === 'm') return menuFlow(i, action, a1);
  if (area === 'c') return configFlow(i, action);
  if (area === 'd') return devFlow(i, action, a1);
  return undefined;
}

async function safeError(i, e) {
  console.error('[erro]', e);
  const payload = { content: 'Algo deu errado ao processar essa ação. Tente novamente em instantes.', flags: EPH };
  try { if (i.deferred || i.replied) await i.followUp(payload); else await i.reply(payload); } catch { /* sem resposta possível */ }
}


/* ----------------------------- boot ----------------------------- */
async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(TOKEN);
  const route = DEV_GUILD_ID ? Routes.applicationGuildCommands(CLIENT_ID, DEV_GUILD_ID) : Routes.applicationCommands(CLIENT_ID);
  await rest.put(route, { body: [COMMAND.toJSON()] });
  console.log(`[cmd] /clonex registrado ${DEV_GUILD_ID ? `no servidor ${DEV_GUILD_ID}` : 'globalmente'}`);
}

function makeClient(withContent) {
  const intents = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates];
  if (withContent) intents.push(GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent);
  const c = new Client({ intents });
  c.on(Events.InteractionCreate, async (i) => {
    try {
      if (i.isChatInputCommand()) return await onCommand(i);
      if (i.isButton() || i.isAnySelectMenu() || i.isModalSubmit()) return await onComponent(i);
    } catch (e) { await safeError(i, e); }
    return undefined;
  });
  c.once(Events.ClientReady, async () => {
    console.log(`[bot] online como ${c.user.tag} (comandos com prefixo: ${withContent ? 'ativos' : 'desativados'})`);
    try { await registerCommands(); } catch (e) { console.error('[cmd] falha ao registrar:', e.message); }
    applyPresence();
  });
  if (withContent) c.on(Events.MessageCreate, (m) => { onMessage(m).catch((e) => console.error('[resgatar]', e)); });
  return c;
}

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
const shutdown = async () => { try { await store?.flush(); } catch { /* ignore */ } process.exit(0); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

(async () => {
  for (const k of ['DISCORD_TOKEN', 'CLIENT_ID', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY']) {
    if (!ENV[k]) { console.error(`[config] variável ausente: ${k} (veja o arquivo .env)`); process.exit(1); }
  }
  store = await Store.create(ENV.SUPABASE_URL, ENV.SUPABASE_SERVICE_KEY);
  console.log('[db] Supabase conectado');
  client = makeClient(PREFIX_ON);
  try { await client.login(TOKEN); } catch (e) {
    if (PREFIX_ON && /disallowed intents/i.test(String(e.message))) {
      console.warn('[bot] Message Content Intent desligada no Developer Portal: iniciando SEM +resgatar/!resgatar. Ligue a intent e reinicie para habilitá-los.');
      try { await client.destroy(); } catch { /* ignore */ }
      client = makeClient(false);
      await client.login(TOKEN);
    } else throw e;
  }
})().catch((e) => { console.error('[boot] falha:', e.message); process.exit(1); });
