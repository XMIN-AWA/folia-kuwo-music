// 酷我音乐音源 —— client 入口（Folium 2 音源模组）。
// 注册 search / songs / playback.audio / lyrics / auth / covers 六项能力。
// 网络一律经 index.cjs 的 api.net（Electron net：不受 CORS 限制、能拿二进制），
// q 参数用 kwcrypt.mjs 的变体 DES 现算（车机版 key "ylzsxkwm"）。
import { qPlay } from './kwcrypt.mjs';

const SEARCH_HOST = 'https://search.kuwo.cn/r.s';
const MOBI_HOST = 'http://nmobi.kuwo.cn/mobi.s?f=kuwo&q=';
const LYRIC_HOST = 'https://m.kuwo.cn/newh5/singles/songinfoandlrc';
// 网页端歌单详情：推荐歌单、搜索结果歌单、自建歌单、收藏夹的 id 都认它。
// PC 端的 pl3_getlist 只认「PC 客户端的歌单 id」，对推荐歌单一律 pid not found，所以优先走这里。
const WEB_PLAYLIST = 'https://wapi.kuwo.cn/api/www/playlist/playListInfo';
const COVER_BASE = 'https://img1.kuwo.cn/star/albumcover/';
const QR_TOKEN = 'https://i.kuwo.cn/qrlogin/token';
const QR_IMAGE = 'https://i.kuwo.cn/qrlogin/qrcode/unionPC/';
const QR_CHECK = 'https://i.kuwo.cn/qrlogin/check/';
const CAR_UA = 'Dalvik/2.1.0 (Linux; U; Android 8; feiyuos Build/xinshidai)';
const AUTH_KEY = 'auth';
const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const WEB_HEADERS = { 'User-Agent': WEB_UA, Referer: 'http://www.kuwo.cn/' };
const CAPTCHA_URL = 'http://wapi.kuwo.cn/api/common/captcha/getcode';
const REG_SMS_URL = 'http://wapi.kuwo.cn/api/www/register/regSms';
const LOGIN_SMS_URL = 'http://wapi.kuwo.cn/api/www/login/loginByMobile';

// 车机版音质档：br + format
const QUALITY = {
  standard: { br: '128kmp3', format: 'mp3' },
  high: { br: '320kmp3', format: 'mp3' },
  lossless: { br: '20000knone', format: 'flac' },
  hires: { br: '20900kmflac', format: 'mflac' },
  ultra: { br: '320kmp3', format: 'mp3' }
};

let env = null; // { call, text, translate, error, pageStore, isPureMusicText }
let store = null;
let deviceId = null;
const songCache = new Map(); // rid -> 搜到时的歌，getSong 用

// ── 小工具 ────────────────────────────────────────────────────────────────

const pageOf = (items, offset, hasMore, total) => ({
  items,
  hasMore,
  nextOffset: offset + items.length,
  ...(total === undefined ? {} : { total })
});

const toMs = (seconds) => {
  const n = Number(seconds);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : 0;
};

const coverUrl = (item) => {
  const short = item && (item.web_albumpic_short || item.web_artistpic_short || '');
  if (!short) return undefined;
  return COVER_BASE + String(short).replace(/^\/+/, '');
};

const ridOf = (item) => String(item && item.MUSICRID ? item.MUSICRID : '').replace(/^MUSIC_/, '');

/** 酷我搜索项 → FoliumSourceSong */
const itemToSong = (item) => {
  const rid = ridOf(item);
  const song = {
    id: rid,
    title: String(item.SONGNAME || ''),
    artists: item.ARTIST ? [{ id: String(item.ARTISTID || ''), name: String(item.ARTIST) }] : [],
    album: {
      id: String(item.ALBUMID || ''),
      name: String(item.ALBUM || ''),
      ...(coverUrl(item) ? { coverUrl: coverUrl(item) } : {})
    },
    durationMs: toMs(item.DURATION),
    // 酷我自己用得到的：付费位、各音质体积
    data: {
      rid,
      pay: String(item.PAY || ''),
      minfo: String(item.N_MINFO || ''),
      ...(item.MVFLAG ? { mv: String(item.MVFLAG) } : {})
    }
  };
  if (rid) songCache.set(rid, song);
  return song;
};

async function getDeviceId() {
  if (deviceId) return deviceId;
  try {
    deviceId = await env.call('deviceId');
  } catch {
    deviceId = '0000000000000000';
  }
  return deviceId;
}

/** 统一请求口：走 main 的 api.net。 */
async function http(url, options) {
  const res = await env.call('fetch', url, options || {});
  if (!res || typeof res !== 'object') throw env.error('network', '请求没有返回结果');
  return res;
}

async function httpText(url, options) {
  const res = await http(url, options);
  if (res.status >= 400) throw env.error('network', 'HTTP ' + res.status + '：' + String(res.text || '').slice(0, 120));
  return String(res.text || '');
}

async function httpJson(url, options) {
  const text = await httpText(url, options);
  try {
    return JSON.parse(text);
  } catch {
    throw env.error('invalid-response', '返回的不是 JSON：' + text.slice(0, 120));
  }
}

// ── 登录态 ────────────────────────────────────────────────────────────────

function readAuth() {
  try {
    const raw = store.get(AUTH_KEY);
    if (!raw) return null;
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (value && value.uid && value.sid) return value;
  } catch {
    /* 没有就是没登录 */
  }
  return null;
}

function writeAuth(auth) {
  try {
    // pageStore 只认同步的简单值；写 null 等于删掉这一项
    store.set(AUTH_KEY, auth ? JSON.stringify(auth) : null);
  } catch {
    /* pageStore 写失败不影响本次会话 */
  }
}

/**
 * 取登录态：先看扫码/保存过的，没有就读电脑版酷我的 config.ini。
 * 这样装了电脑版酷我的人开箱即用，没装的才需要扫码。
 */
async function resolveAuth() {
  const saved = readAuth();
  if (saved) return saved;
  try {
    const pc = await env.call('pcAuth');
    if (pc && pc.ok && pc.uid && pc.sid) {
      const auth = {
        uid: String(pc.uid),
        sid: String(pc.sid),
        nick: String(pc.nick || ''),
        via: 'pc',
        savedAt: Date.now()
      };
      writeAuth(auth);
      return auth;
    }
  } catch {
    /* 没装电脑版酷我，正常情况 */
  }
  return null;
}

// ── 收藏（我喜欢听）：走 nplserver pl.svc 官方接口，HTTP 明文 ─────────────────
const PLSVC = 'http://nplserver.kuwo.cn/pl.svc';
const PLSVC_UA = 'kwmusic/9.6.0.0';
let likesCache = { at: 0, ids: [] };

function plsCommon(auth) {
  const ts = String(Date.now());
  return (
    'encode=utf-8&plat=pc&corp=kuwo' +
    '&uid=' + encodeURIComponent(auth.uid) +
    '&sid=' + encodeURIComponent(auth.sid) +
    '&devid=0&prod=MUSIC_9.6.0.0_UG1&ttime=' + ts + '&source=%20'
  );
}

async function fetchUserLists(auth) {
  const url = PLSVC + '?op=pl3_getuserlists&' + plsCommon(auth);
  const data = await httpJson(url, { headers: { 'User-Agent': PLSVC_UA } });
  return data && Array.isArray(data.plist) ? data.plist : [];
}

/** pl3_getlist 的一首歌 → Folia 歌曲对象（同时塞进 songCache） */
function plsItemToSong(x) {
  const id = String((x && x.id) || '');
  if (!id) return null;
  const cached = songCache.get(id);
  if (cached) return cached;
  const pic = String((x && x.albumpic) || '');
  const song = {
    id,
    title: String(x.name || ''),
    artists: x.artist ? [{ id: String(x.artistid || ''), name: String(x.artist) }] : [],
    album: {
      id: String(x.albumid || ''),
      name: String(x.album || ''),
      ...(pic ? { coverUrl: pic } : {})
    },
    durationMs: toMs(x.duration),
    data: { rid: id, pay: String(x.pay || '') }
  };
  songCache.set(id, song);
  return song;
}

/** 拉任意歌单的全部歌曲。sig 必须传 0，传版本号服务器只回 songchange:false + info:null */
async function fetchPlaylistSongs(pid, auth) {
  const url =
    PLSVC + '?op=pl3_getlist&pid=' + encodeURIComponent(String(pid)) +
    '&sig=0&pn=0&' + plsCommon(auth);
  const data = await httpJson(url, { headers: { 'User-Agent': PLSVC_UA } });
  const ml = data && data.info && Array.isArray(data.info.musiclist) ? data.info.musiclist : [];
  return ml.map(plsItemToSong).filter(Boolean);
}

/** 网页端 playListInfo 的一首歌 → Folia 歌曲对象 */
function webItemToSong(x) {
  const id = String((x && x.rid) || '');
  if (!id) return null;
  const cached = songCache.get(id);
  if (cached) return cached;
  const pic = String((x && x.albumpic) || x.pic || '');
  const song = {
    id,
    title: String(x.name || ''),
    artists: x.artist ? [{ id: String(x.artistid || ''), name: String(x.artist) }] : [],
    album: {
      id: String(x.albumid || ''),
      name: String(x.album || ''),
      ...(pic ? { coverUrl: pic } : {})
    },
    durationMs: toMs(x.duration),
    data: { rid: id, pay: String(x.pay || '') }
  };
  songCache.set(id, song);
  return song;
}

/**
 * 网页端歌单取歌：推荐歌单、搜索到的歌单、自建歌单、收藏夹都走这里。
 * 接口每页最多 100 首、pn 从 1 开始；offset 不对齐时最多拉两页再切片。
 */
async function fetchWebPlaylistPage(pid, offset, limit) {
  const rn = Math.max(1, Math.min(100, Number(limit) || 100));
  const off = Math.max(0, Number(offset) || 0);
  const startPage = Math.floor(off / rn);
  const fetchPage = async (pn) => {
    const url =
      WEB_PLAYLIST + '?pid=' + encodeURIComponent(String(pid)) +
      '&pn=' + pn + '&rn=' + rn + '&httpsStatus=1';
    const data = await httpJson(url, { headers: WEB_HEADERS });
    const d = data && data.data;
    if (!d) return { songs: [], total: undefined };
    const list = Array.isArray(d.musicList) ? d.musicList : [];
    const total = Number(d.total);
    return {
      songs: list.map(webItemToSong).filter(Boolean),
      total: Number.isFinite(total) && total > 0 ? total : undefined
    };
  };

  const skip = off - startPage * rn;
  const first = await fetchPage(startPage + 1);
  const collected = first.songs.slice();
  let total = first.total;
  // offset 不对齐时本页取不满，补拉下一页
  if (first.songs.length && skip + rn > first.songs.length) {
    try {
      const second = await fetchPage(startPage + 2);
      if (second.songs.length) collected.push(...second.songs);
      if (total === undefined) total = second.total;
    } catch {
      /* 补页失败就用已有的 */
    }
  }
  return { songs: collected.slice(skip, skip + rn), total };
}

async function fetchLikes() {
  const now = Date.now();
  if (likesCache.at && now - likesCache.at < 5 * 60 * 1000) return likesCache;
  const auth = await resolveAuth();
  if (!auth) {
    likesCache = { at: now, ids: [] };
    return likesCache;
  }
  try {
    const lists = await fetchUserLists(auth);
    const fav = lists.find((p) => p && p.type === 'MYFAVORITE');
    if (!fav || !fav.id) {
      likesCache = { at: now, ids: [] };
      return likesCache;
    }
    const songs = await fetchPlaylistSongs(fav.id, auth);
    const ids = songs.map((song) => song.id);
    likesCache = { at: now, ids, pid: String(fav.id) };
    return likesCache;
  } catch (error) {
    likesCache = { at: now, ids: [] };
    return likesCache;
  }
}

async function requireAuth() {
  const auth = await resolveAuth();
  if (!auth) {
    throw env.error('auth-required', '还没登录酷我音乐：装了电脑版酷我会自动读取登录态，否则请扫码登录');
  }
  return auth;
}

/** 车机版取流参数（明文） */
function buildPlain(rid, quality, auth, dev) {
  const q = QUALITY[quality] || QUALITY.lossless;
  return [
    'user=' + dev,
    'android_id=' + dev,
    'prod=kwplayer_ar_11.3.2.0',
    'corp=kuwo',
    'newver=3',
    'vipver=11.3.2.0',
    'source=kwplayercar_ar_6.0.0.9_B_jiakong_vh.apk',
    'p2p=1',
    'type=convert_url_with_sign',
    'br=' + q.br,
    'format=' + q.format,
    'sig=0',
    'rid=' + rid,
    'priority=bitrate',
    'network=WIFI',
    'localUid=-1',
    'mode=audition',
    'token=aae8c712d440873b5e2cc16065086b0b',
    'bc_token=6524bc1bc7aa519c8b8ca54a8b44525c',
    'timestamp=1795304455',
    'uid=' + auth.uid,
    'loginUid=' + auth.uid,
    'loginSid=' + auth.sid,
    'payUid=' + auth.uid,
    'downloadPay=111111111111',
    'playPay=111111111111',
    'isstar=false',
    'surl=1'
  ].join('&');
}

// ── 能力：search@1 ────────────────────────────────────────────────────────

function searchUrl(query, limit, offset, ft) {
  const rn = Math.max(1, Math.min(50, Number(limit) || 30));
  const pn = Math.max(0, Math.floor((Number(offset) || 0) / rn));
  return (
    SEARCH_HOST +
    '?client=kt&all=' + encodeURIComponent(String(query || '')) +
    '&pn=' + pn + '&rn=' + rn +
    '&uid=0&ver=kwplayer_ar_9.2.2.1&vipver=1' +
    '&show_copyright_off=1&newver=1&ft=' + ft + '&cluster=0&strategy=2012' +
    '&encoding=utf8&rformat=json&mobi=1'
  );
}

async function searchSongs(query, limit, offset) {
  const off = Math.max(0, Number(offset) || 0);
  const data = await httpJson(searchUrl(query, limit, off, 'music'), {
    headers: { Referer: 'https://www.kuwo.cn/' }
  });
  const list = Array.isArray(data.abslist) ? data.abslist : [];
  const items = list.filter((x) => ridOf(x)).map(itemToSong);
  const total = Number(data.TOTAL);
  const hasTotal = Number.isFinite(total) && total > 0;
  return pageOf(items, off, hasTotal ? off + items.length < total : items.length > 0, hasTotal ? total : undefined);
}

async function searchAlbums(query, limit, offset) {
  const off = Math.max(0, Number(offset) || 0);
  const data = await httpJson(searchUrl(query, limit, off, 'album'), {
    headers: { Referer: 'https://www.kuwo.cn/' }
  });
  const list = Array.isArray(data.albumlist) ? data.albumlist : [];
  const items = list.map((x) => {
    const rel = String(x.pic || '');
    const cover = rel ? 'https://img2.kuwo.cn/star/albumcover/' + rel.replace(/^\/+/, '') : (String(x.img || x.hts_img || '') || undefined);
    return {
      id: String(x.albumid || x.id || ''),
      title: String(x.name || x.album || ''),
      artists: x.artist ? [{ id: String(x.artistid || ''), name: String(x.artist) }] : [],
      coverUrl: cover,
      trackCount: Number(x.musiccnt) || undefined,
      description: String(x.info || '') || undefined,
      releasedAt: String(x.pub || '') || undefined
    };
  }).filter((x) => x.id && x.title);
  const total = Number(data.TOTAL);
  const hasTotal = Number.isFinite(total) && total > 0;
  return pageOf(items, off, hasTotal ? off + items.length < total : items.length > 0, hasTotal ? total : undefined);
}

async function searchPlaylists(query, limit, offset) {
  const off = Math.max(0, Number(offset) || 0);
  const data = await httpJson(searchUrl(query, limit, off, 'playlist'), {
    headers: { Referer: 'https://www.kuwo.cn/' }
  });
  const list = Array.isArray(data.abslist) ? data.abslist : [];
  const items = list.map((x) => ({
    id: String(x.playlistid || x.DC_TARGETID || ''),
    title: String(x.name || x.NAME || ''),
    creator: String(x.nickname || x.USERNAME || ''),
    coverUrl: String(x.hts_pic || x.pic || '') || undefined,
    trackCount: Number(x.songnum || x.SONGCNT || x.total) || undefined,
    description: String(x.intro || '') || undefined,
    tags: String(x.tags || '') || undefined
  })).filter((x) => x.id && x.title);
  const total = Number(data.TOTAL);
  const hasTotal = Number.isFinite(total) && total > 0;
  return pageOf(items, off, hasTotal ? off + items.length < total : items.length > 0, hasTotal ? total : undefined);
}

// ── 能力：recommendations@1 ──────────────────────────────────────────────
// 酷我「推荐歌单」：wapi.kuwo.cn 的 getRcmPlayList（网页端用的那个，返回真实数据）
const RCM_PLAYLIST = 'https://wapi.kuwo.cn/api/www/classify/playlist/getRcmPlayList';

async function getRecommendedCollections(limit) {
  const rn = Math.max(1, Math.min(50, Number(limit) || 20));
  const data = await httpJson(RCM_PLAYLIST + '?pn=1&rn=' + rn + '&order=hot', {
    headers: { Referer: 'https://www.kuwo.cn/', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
  });
  const list = data && data.data && Array.isArray(data.data.data) ? data.data.data : [];
  // recommendations@1.getRecommendedCollections 要返回「歌单对象数组」，不是分页对象。
  return list
    .map((x) => ({
      id: String(x.id || ''),
      name: String(x.name || ''),
      type: 'playlist',
      ...(x.uname ? { creator: { name: String(x.uname) } } : {}),
      ...(x.img ? { coverUrl: String(x.img) } : {}),
      ...(Number(x.total) ? { trackCount: Number(x.total) } : {}),
      ...(Number(x.listencnt) ? { playCount: Number(x.listencnt) } : {}),
      ...(x.desc || x.info ? { description: String(x.desc || x.info) } : {})
    }))
    .filter((x) => x.id && x.name);
}

// ── 能力：songs@1 ─────────────────────────────────────────────────────────

async function getSong(id) {
  const key = String(id);
  const cached = songCache.get(key);
  if (cached) return cached;
  return {
    id: key,
    title: '',
    artists: [],
    album: {},
    durationMs: 0
  };
}

async function getSongs(ids) {
  return (Array.isArray(ids) ? ids : []).map((id) => getSong(id));
}

// ── 能力：playback.audio@1 ────────────────────────────────────────────────

async function requestAudioData(rid, quality, auth, dev) {
  const plain = buildPlain(rid, quality, auth, dev);
  const q = qPlay(plain);
  const data = await httpJson(MOBI_HOST + encodeURIComponent(q), {
    headers: { 'User-Agent': CAR_UA }
  });
  if (!data || data.code !== 200 || !data.data) {
    throw env.error('not-playable', '酷我没有给地址：' + String((data && (data.msg || data.code)) || ''));
  }
  return data;
}

async function getAudioSource(song, quality) {
  const auth = await requireAuth();
  const rid = String(song && song.id ? song.id : song || '');
  if (!rid) throw env.error('invalid-response', '这首歌没有 rid');
  const dev = await getDeviceId();
  const want = QUALITY[quality] ? quality : 'lossless';
  const data = await requestAudioData(rid, want, auth, dev);
  const d = data.data || {};
  const url = d.url || d.surl;
  if (want === 'hires') {
    const ekey = String(d.ekey || '');
    if (ekey && d.format === 'mflac' && url) {
      try {
        // 母带（mflac）下到本地解密成 FLAC，经 api.media 给播放器一个本地 URL
        const r = await env.call('prepareMaster', rid, String(url), ekey);
        if (r && r.url) return { url: String(r.url), quality: 'hires' };
      } catch {
        /* 母带解密失败 → 退回无损 FLAC */
      }
    }
    // 没有母带档或解密失败：重新要一份标准无损 FLAC
    try {
      const fb = await requestAudioData(rid, 'lossless', auth, dev);
      const fbUrl = (fb.data && (fb.data.url || fb.data.surl)) || '';
      if (fbUrl) return { url: String(fbUrl), quality: 'lossless' };
    } catch {
      /* 用原始响应兜底 */
    }
    if (url) return { url: String(url), quality: 'lossless' };
  }
  if (!url) throw env.error('not-playable', '返回里没有 url');
  return { url: String(url), quality: want };
}

// ── 能力：lyrics@1 ────────────────────────────────────────────────────────

const parseLrc = (text) => {
  const lines = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const m = raw.match(/^\[(\d+):(\d+)(?:\.(\d+))?\](.*)$/);
    if (!m) continue;
    const ms = Number(m[1]) * 60000 + Number(m[2]) * 1000 + Number((m[3] || '0').padEnd(3, '0').slice(0, 3));
    const text2 = m[4].trim();
    if (text2) lines.push({ timeMs: ms, text: text2 });
  }
  lines.sort((a, b) => a.timeMs - b.timeMs);
  return lines;
};

async function getLyrics(song) {
  if (!song || !song.id) return null;
  // 先试新接口，失败回落到老接口
  try {
    const data = await httpJson(LYRIC_HOST + '?musicId=' + encodeURIComponent(String(song.id)));
    const lrc = data && data.data && data.data.lrclist;
    if (Array.isArray(lrc) && lrc.length) {
      const lines = lrc
        .map((x) => ({ timeMs: Math.round(Number(x.time) * 1000), text: String(x.lineLyric || '').trim() }))
        .filter((x) => x.text && Number.isFinite(x.timeMs));
      if (lines.length) return { lines };
    }
  } catch {
    /* 下一个接口 */
  }
  try {
    const text = await httpText(
      'http://mlyric.kuwo.cn/mobi.s?f=kuwo&q=' +
        encodeURIComponent(qPlay('type=lyric&rid=' + String(song.id) + '&lrcx=1&fmt=lrc'))
    );
    const lines = parseLrc(text);
    if (lines.length) return { lines };
  } catch {
    /* 没有歌词就算了 */
  }
  return null;
}

// ── 能力：auth@1 ──────────────────────────────────────────────────────────

async function startLogin() {
  const dev = await getDeviceId();
  const url =
    QR_TOKEN +
    '?devId=' + encodeURIComponent(dev) +
    '&devName=PC&src=mbox&from=pc&devType=pc&version=1.0.0';
  const data = await httpJson(url);
  if (!data || data.ret !== 0 || !data.token) {
    throw env.error('network', '拿不到二维码：' + String((data && data.msg) || data.ret));
  }
  return String(data.token);
}

async function createQr(key) {
  // 直接给图片地址：宿主用 <img> 加载，不用把 JPEG 搬进内存
  return QR_IMAGE + encodeURIComponent(String(key));
}

const PICK_UID = (o) => o.uid || o.userid || o.userId || o.netid || o.netId || o.kuwoId || '';
const PICK_SID = (o) => o.sid || o.sessionid || o.sessionId || o.session || o.ssid || '';

async function checkLogin(key) {
  const data = await httpJson(QR_CHECK + encodeURIComponent(String(key)));
  const ret = Number(data && data.ret);
  if (ret === 1001 || ret === 11000) return { state: 'waiting', message: '等手机扫码' };
  if (ret === 1002) return { state: 'scanned', message: '已扫码，请在手机上确认' };
  if (ret === 1003 || ret === 1004) return { state: 'expired', message: '二维码过期了，刷新一下' };
  // 其余按成功处理，尽量把 uid/sid 从各个位置挖出来
  const data2 = (data && data.data) || {};
  const uid = PICK_UID(data) || PICK_UID(data2);
  const sid = PICK_SID(data) || PICK_SID(data2);
  if (uid && sid) {
    writeAuth({ uid: String(uid), sid: String(sid), nick: String(data.nickname || data2.nickname || ''), via: 'qrcode', savedAt: Date.now() });
    return { state: 'confirmed', message: '登录成功' };
  }
  return { state: 'error', message: '扫码后没拿到登录信息：' + String((data && data.msg) || ret) };
}

async function getLoginStatus() {
  const auth = await resolveAuth();
  if (!auth) return null;
  let nick = auth.nick || '';
  try {
    const res = await env.call('verify', auth.uid, auth.sid);
    if (!res || res.ok !== true) {
      // 失效了就清掉，别让宿主一直在登录态里
      writeAuth(null);
      return null;
    }
  } catch {
    /* 网络不好时先当登录着 */
  }
  return { id: String(auth.uid), name: nick || '酷我用户 ' + String(auth.uid).slice(-4), ...(nick ? { nickname: nick } : {}) };
}

async function logout() {
  writeAuth(null);
}

const getLoginTexts = () => ({
  title: env.text('login.title'),
  note: env.text('login.note')
});

// ── 能力：covers@1 ────────────────────────────────────────────────────────

const covers = {
  hosts: ['img1.kuwo.cn', 'img2.kuwo.cn', 'img3.kuwo.cn', 'img4.kuwo.cn'],
  sized(url, size) {
    if (!url) return null;
    // 酷我的尺寸在路径里（120/700/1000），把第一段数字换掉
    return String(url).replace(/\/star\/albumcover\/\d+\//, '/star/albumcover/' + (size || 300) + '/');
  },
  identity(url) {
    return url ? String(url).replace(/\/star\/albumcover\/\d+\//, '/star/albumcover/') : null;
  },
  original(url) {
    return url ? String(url).replace(/\/star\/albumcover\/\d+\//, '/star/albumcover/1000/') : null;
  },
  requestedSize(url) {
    const m = String(url || '').match(/\/star\/albumcover\/(\d+)\//);
    return m ? Number(m[1]) : undefined;
  }
};

// ── 注册 ──────────────────────────────────────────────────────────────────

function createSource(api) {
  env = api;
  store = api.pageStore('kuwo');
  return {
    id: 'kuwo',
    displayName: api.text('name.lyrics'),
    shortName: api.text('name.short'),
    mark: { letter: '酷', color: '#ff7a00' },
    capabilities: {
      'search@1': {
        searchSongs,
        searchAlbums,
        searchPlaylists
      },
      'recommendations@1': {
        getRecommendedCollections
      },
      'songs@1': {
        getSong,
        getSongs,
        songsPerRequest: 50,
        metadataMatch: true
      },
      'playback.audio@1': {
        // 这几档由 Folia 画成音质切换按钮；不声明它就只有默认档、没有切换入口。
        audioQualityLevels: ['standard', 'high', 'lossless', 'hires'],
        getAudioSource
      },
      'catalog@1': {
        // 点进歌单/「我喜欢听」/推荐歌单时 Folia 会调这里拿曲目
        async getPlaylistTracks(id, limit, offset) {
          const pid = String(id || '');
          if (!pid) return pageOf([], 0, false);
          const off = Math.max(0, Number(offset) || 0);
          const n = Math.max(1, Number(limit) || 100);
          // 网页端接口能认所有歌单 id（推荐歌单的 id 属于网页体系，pl3_getlist 一律 pid not found）
          try {
            const page = await fetchWebPlaylistPage(pid, off, n);
            if (page.songs.length) {
              const total = page.total;
              const hasMore = total === undefined ? page.songs.length >= n : off + page.songs.length < total;
              return pageOf(page.songs, off, hasMore, total);
            }
            // 接口明确回了 total 但没有歌：电台夹/空歌单，直接给空，不去试 pl3
            if (page.total !== undefined) return pageOf([], off, false, page.total);
          } catch {
            /* 网页接口不认这个 id 时回落到 PC 端 pl3_getlist */
          }
          const auth = await resolveAuth();
          if (!auth) return pageOf([], off, false);
          const all = await fetchPlaylistSongs(pid, auth);
          const items = all.slice(off, off + n);
          return pageOf(items, off, off + items.length < all.length, all.length);
        }
      },
      'lyrics@1': {
        crossSource: { name: api.text('name.lyrics') },
        getLyrics
      },
      'auth@1': {
        getLoginTexts,
        getLoginStatus,
        logout,
        startLogin,
        createQr,
        checkLogin,
        getLoginTtlMs: () => 180000,
      },
      'covers@1': covers,
      'library@1': {
        // 收藏（我喜欢听）走酷我官方 pl.svc 接口，只要有登录态就能用，不依赖本机装酷我。
        // 1) pl3_getuserlists 拿用户歌单列表，其中 type === 'MYFAVORITE' 就是「我喜欢听」
        // 2) pl3_getlist?pid=<id>&sig=0 拉全量歌曲（sig 必须传 0，传版本号服务器只回 songchange:false + info:null）
        async getLikedSongIds() {
          const likes = await fetchLikes();
          return likes.ids;
        },
        async getLikedSongCount() {
          const likes = await fetchLikes();
          return likes.ids.length;
        },
        async getUserPlaylists() {
          const auth = await resolveAuth();
          if (!auth) return { items: [], hasMore: false };
          try {
            const lists = await fetchUserLists(auth);
            const items = lists
              // RADIO 是「订阅的电台夹」，里面是 9 个电台而不是歌，点进去永远空的，所以不展示
              .filter((p) => p && p.id && p.type !== 'ORDER' && p.type !== 'RADIO')
              .map((p) => ({
                id: String(p.id),
                name: p.title || (p.type === 'MYFAVORITE' ? '我喜欢听' : p.type === 'PC_DEFAULT' ? '默认列表' : '歌单'),
                type: 'playlist',
                ...(p.pic ? { coverUrl: p.pic } : {}),
                ...(Number(p.musicnum) ? { trackCount: Number(p.musicnum) } : {})
              }));
            return { items, hasMore: false };
          } catch (error) {
            return { items: [], hasMore: false };
          }
        }
      }
    }
  };
}


export default function activate(folium) {
  // 必须在第一个 await 之前注册
  folium.sources.register(
    createSource({
      call: (name, ...args) => folium.rpc.call(name, ...args),
      text: (key, params) => folium.i18n.key(key, params),
      translate: (key, params) => folium.i18n.text(key, params),
      error: (code, message, details) => folium.sources.error(code, message, details),
      isPureMusicText: (text) => folium.lyrics.isPureMusicText(text),
      pageStore: (id) => folium.sources.pageStore(id)
    })
  );

  return () => {
    songCache.clear();
    env = null;
    store = null;
  };
}
