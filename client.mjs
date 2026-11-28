import { qPlay } from './kwcrypt.mjs';

const SEARCH_HOST = 'https://search.kuwo.cn/r.s';
const MOBI_HOST = 'http://nmobi.kuwo.cn/mobi.s?f=kuwo&q=';
const LYRIC_HOST = 'https://m.kuwo.cn/newh5/singles/songinfoandlrc';
const WEB_PLAYLIST = 'https://wapi.kuwo.cn/api/www/playlist/playListInfo';
const RCM_PLAYLIST = 'https://wapi.kuwo.cn/api/www/classify/playlist/getRcmPlayList';
const PLSVC = 'http://nplserver.kuwo.cn/pl.svc';
const COVER_BASE = 'https://img1.kuwo.cn/star/albumcover/';
const QR_TOKEN = 'https://i.kuwo.cn/qrlogin/token';
const QR_IMAGE = 'https://i.kuwo.cn/qrlogin/qrcode/unionPC/';
const QR_CHECK = 'https://i.kuwo.cn/qrlogin/check/';
const CAR_UA = 'Dalvik/2.1.0 (Linux; U; Android 8; feiyuos Build/xinshidai)';
const PLSVC_UA = 'kwmusic/9.6.0.0';
const AUTH_KEY = 'auth';
const WEB_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Referer: 'http://www.kuwo.cn/'
};

const QUALITY = {
  standard: { br: '128kmp3', format: 'mp3' },
  high: { br: '320kmp3', format: 'mp3' },
  lossless: { br: '20000knone', format: 'flac' }
};

let env = null;
let store = null;
let deviceId = null;
const songCache = new Map();
let likesCache = { at: 0, ids: [] };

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
  return short ? COVER_BASE + String(short).replace(/^\/+/, '') : undefined;
};

const ridOf = (item) => String(item && item.MUSICRID ? item.MUSICRID : '').replace(/^MUSIC_/, '');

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

function readAuth() {
  try {
    const raw = store.get(AUTH_KEY);
    if (!raw) return null;
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (value && value.uid && value.sid) return value;
  } catch {}
  return null;
}

function writeAuth(auth) {
  try {
    store.set(AUTH_KEY, auth ? JSON.stringify(auth) : null);
  } catch {}
}

async function resolveAuth() {
  const saved = readAuth();
  if (saved) return saved;
  try {
    const pc = await env.call('pcAuth');
    if (pc && pc.ok && pc.uid && pc.sid) {
      const auth = {
        uid: String(pc.uid),
        sid: String(pc.sid),
        nick: String(pc.nick || '')
      };
      writeAuth(auth);
      return auth;
    }
  } catch {}
  return null;
}

function plsCommon(auth) {
  return (
    'encode=utf-8&plat=pc&corp=kuwo' +
    '&uid=' + encodeURIComponent(auth.uid) +
    '&sid=' + encodeURIComponent(auth.sid) +
    '&devid=0&prod=MUSIC_9.6.0.0_UG1&ttime=' + String(Date.now()) + '&source=%20'
  );
}

async function fetchUserLists(auth) {
  const data = await httpJson(PLSVC + '?op=pl3_getuserlists&' + plsCommon(auth), {
    headers: { 'User-Agent': PLSVC_UA }
  });
  return data && Array.isArray(data.plist) ? data.plist : [];
}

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

async function fetchPlaylistSongs(pid, auth) {
  const data = await httpJson(
    PLSVC + '?op=pl3_getlist&pid=' + encodeURIComponent(String(pid)) + '&sig=0&pn=0&' + plsCommon(auth),
    { headers: { 'User-Agent': PLSVC_UA } }
  );
  const ml = data && data.info && Array.isArray(data.info.musiclist) ? data.info.musiclist : [];
  return ml.map(plsItemToSong).filter(Boolean);
}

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

async function fetchWebPlaylistPage(pid, offset, limit) {
  const rn = Math.max(1, Math.min(100, Number(limit) || 100));
  const off = Math.max(0, Number(offset) || 0);
  const startPage = Math.floor(off / rn);
  const fetchPage = async (pn) => {
    const data = await httpJson(
      WEB_PLAYLIST + '?pid=' + encodeURIComponent(String(pid)) + '&pn=' + pn + '&rn=' + rn + '&httpsStatus=1',
      { headers: WEB_HEADERS }
    );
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
  if (first.songs.length && skip + rn > first.songs.length) {
    try {
      const second = await fetchPage(startPage + 2);
      if (second.songs.length) collected.push(...second.songs);
      if (total === undefined) total = second.total;
    } catch {}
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
    likesCache = { at: now, ids: songs.map((song) => song.id), pid: String(fav.id) };
    return likesCache;
  } catch {
    likesCache = { at: now, ids: [] };
    return likesCache;
  }
}

async function requireAuth() {
  const auth = await resolveAuth();
  if (!auth) throw env.error('auth-required', '还没登录酷我音乐：装了电脑版酷我会自动读取登录态，否则请扫码登录');
  return auth;
}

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

const searchPage = (items, off, data) => {
  const total = Number(data.TOTAL);
  const hasTotal = Number.isFinite(total) && total > 0;
  return pageOf(items, off, hasTotal ? off + items.length < total : items.length > 0, hasTotal ? total : undefined);
};

const SEARCH_HEADERS = { headers: { Referer: 'https://www.kuwo.cn/' } };

async function searchSongs(query, limit, offset) {
  const off = Math.max(0, Number(offset) || 0);
  const data = await httpJson(searchUrl(query, limit, off, 'music'), SEARCH_HEADERS);
  const list = Array.isArray(data.abslist) ? data.abslist : [];
  return searchPage(list.filter((x) => ridOf(x)).map(itemToSong), off, data);
}

async function searchAlbums(query, limit, offset) {
  const off = Math.max(0, Number(offset) || 0);
  const data = await httpJson(searchUrl(query, limit, off, 'album'), SEARCH_HEADERS);
  const list = Array.isArray(data.albumlist) ? data.albumlist : [];
  const items = list
    .map((x) => {
      const rel = String(x.pic || '');
      const cover = rel
        ? 'https://img2.kuwo.cn/star/albumcover/' + rel.replace(/^\/+/, '')
        : String(x.img || x.hts_img || '') || undefined;
      return {
        id: String(x.albumid || x.id || ''),
        title: String(x.name || x.album || ''),
        artists: x.artist ? [{ id: String(x.artistid || ''), name: String(x.artist) }] : [],
        coverUrl: cover,
        trackCount: Number(x.musiccnt) || undefined,
        description: String(x.info || '') || undefined,
        releasedAt: String(x.pub || '') || undefined
      };
    })
    .filter((x) => x.id && x.title);
  return searchPage(items, off, data);
}

async function searchPlaylists(query, limit, offset) {
  const off = Math.max(0, Number(offset) || 0);
  const data = await httpJson(searchUrl(query, limit, off, 'playlist'), SEARCH_HEADERS);
  const list = Array.isArray(data.abslist) ? data.abslist : [];
  const items = list
    .map((x) => ({
      id: String(x.playlistid || x.DC_TARGETID || ''),
      title: String(x.name || x.NAME || ''),
      creator: String(x.nickname || x.USERNAME || ''),
      coverUrl: String(x.hts_pic || x.pic || '') || undefined,
      trackCount: Number(x.songnum || x.SONGCNT || x.total) || undefined,
      description: String(x.intro || '') || undefined,
      tags: String(x.tags || '') || undefined
    }))
    .filter((x) => x.id && x.title);
  return searchPage(items, off, data);
}

async function getRecommendedCollections(limit) {
  const rn = Math.max(1, Math.min(50, Number(limit) || 20));
  const data = await httpJson(RCM_PLAYLIST + '?pn=1&rn=' + rn + '&order=hot', { headers: WEB_HEADERS });
  const list = data && data.data && Array.isArray(data.data.data) ? data.data.data : [];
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

function getSong(id) {
  const key = String(id);
  const cached = songCache.get(key);
  if (cached) return cached;
  return { id: key, title: '', artists: [], album: {}, durationMs: 0 };
}

async function getSongs(ids) {
  return (Array.isArray(ids) ? ids : []).map((id) => getSong(id));
}

async function getAudioSource(song, quality) {
  const auth = await requireAuth();
  const rid = String(song && song.id ? song.id : song || '');
  if (!rid) throw env.error('invalid-response', '这首歌没有 rid');
  const dev = await getDeviceId();
  const data = await httpJson(MOBI_HOST + encodeURIComponent(qPlay(buildPlain(rid, quality, auth, dev))), {
    headers: { 'User-Agent': CAR_UA }
  });
  if (!data || data.code !== 200 || !data.data) {
    throw env.error('not-playable', '酷我没有给地址：' + String((data && (data.msg || data.code)) || ''));
  }
  const url = data.data.url || data.data.surl;
  if (!url) throw env.error('not-playable', '返回里没有 url');
  return { url: String(url), quality: String(quality || 'lossless') };
}

async function getLyrics(song) {
  if (!song || !song.id) return null;
  const url = LYRIC_HOST + '?musicId=' + encodeURIComponent(String(song.id)) + '&httpsStatus=1&lrcx=1';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const data = await httpJson(url);
      const lrc = data && data.data && data.data.lrclist;
      if (Array.isArray(lrc)) {
        const lines = lrc
          .map((x) => ({ timeMs: Math.round(Number(x.time) * 1000), text: String(x.lineLyric || '').trim() }))
          .filter((x) => x.text && Number.isFinite(x.timeMs));
        return lines.length ? { lines } : null;
      }
      return null;
    } catch {
      if (attempt === 1) return null;
    }
  }
  return null;
}

async function startLogin() {
  const dev = await getDeviceId();
  const data = await httpJson(
    QR_TOKEN + '?devId=' + encodeURIComponent(dev) + '&devName=PC&src=mbox&from=pc&devType=pc&version=1.0.0'
  );
  if (!data || data.ret !== 0 || !data.token) {
    throw env.error('network', '拿不到二维码：' + String((data && data.msg) || data.ret));
  }
  return String(data.token);
}

async function createQr(key) {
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
  const data2 = (data && data.data) || {};
  const uid = PICK_UID(data) || PICK_UID(data2);
  const sid = PICK_SID(data) || PICK_SID(data2);
  if (uid && sid) {
    const nick = String(data.nickname || data2.nickname || '');
    writeAuth({ uid: String(uid), sid: String(sid), nick });
    return { state: 'confirmed', message: '登录成功' };
  }
  return { state: 'error', message: '扫码后没拿到登录信息：' + String((data && data.msg) || ret) };
}

async function getLoginStatus() {
  const auth = await resolveAuth();
  if (!auth) return null;
  const nick = auth.nick || '';
  try {
    const res = await env.call('verify', auth.uid, auth.sid);
    if (!res || res.ok !== true) {
      writeAuth(null);
      return null;
    }
  } catch {}
  return {
    id: String(auth.uid),
    name: nick || '酷我用户 ' + String(auth.uid).slice(-4),
    ...(nick ? { nickname: nick } : {})
  };
}

async function logout() {
  writeAuth(null);
}

const getLoginTexts = () => ({
  title: env.text('login.title'),
  note: env.text('login.note')
});

const covers = {
  hosts: ['img1.kuwo.cn', 'img2.kuwo.cn', 'img3.kuwo.cn', 'img4.kuwo.cn'],
  sized(url, size) {
    if (!url) return null;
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

async function getPlaylistTracks(id, limit, offset) {
  const pid = String(id || '');
  if (!pid) return pageOf([], 0, false);
  const off = Math.max(0, Number(offset) || 0);
  const n = Math.max(1, Number(limit) || 100);
  try {
    const page = await fetchWebPlaylistPage(pid, off, n);
    if (page.songs.length) {
      const total = page.total;
      const hasMore = total === undefined ? page.songs.length >= n : off + page.songs.length < total;
      return pageOf(page.songs, off, hasMore, total);
    }
    if (page.total !== undefined) return pageOf([], off, false, page.total);
  } catch {}
  const auth = await resolveAuth();
  if (!auth) return pageOf([], off, false);
  const all = await fetchPlaylistSongs(pid, auth);
  const items = all.slice(off, off + n);
  return pageOf(items, off, off + items.length < all.length, all.length);
}

async function getLikedSongIds() {
  return (await fetchLikes()).ids;
}

async function getLikedSongCount() {
  return (await fetchLikes()).ids.length;
}

async function getUserPlaylists() {
  const auth = await resolveAuth();
  if (!auth) return { items: [], hasMore: false };
  try {
    const lists = await fetchUserLists(auth);
    const items = lists
      .filter((p) => p && p.id && p.type !== 'ORDER' && p.type !== 'RADIO')
      .map((p) => ({
        id: String(p.id),
        name: p.title || (p.type === 'MYFAVORITE' ? '我喜欢听' : p.type === 'PC_DEFAULT' ? '默认列表' : '歌单'),
        type: 'playlist',
        ...(p.pic ? { coverUrl: p.pic } : {}),
        ...(Number(p.musicnum) ? { trackCount: Number(p.musicnum) } : {})
      }));
    return { items, hasMore: false };
  } catch {
    return { items: [], hasMore: false };
  }
}

function createSource(api) {
  env = api;
  store = api.pageStore('kuwo');
  return {
    id: 'kuwo',
    displayName: api.text('name.lyrics'),
    shortName: api.text('name.short'),
    mark: { letter: '酷', color: '#ff7a00' },
    capabilities: {
      'search@1': { searchSongs, searchAlbums, searchPlaylists },
      'recommendations@1': { getRecommendedCollections },
      'songs@1': { getSong, getSongs, songsPerRequest: 50, metadataMatch: true },
      'playback.audio@1': {
        audioQualityLevels: ['standard', 'high', 'lossless'],
        getAudioSource
      },
      'catalog@1': { getPlaylistTracks },
      'lyrics@1': { crossSource: { name: api.text('name.lyrics') }, getLyrics },
      'auth@1': {
        getLoginTexts,
        getLoginStatus,
        logout,
        startLogin,
        createQr,
        checkLogin,
        getLoginTtlMs: () => 180000
      },
      'covers@1': covers,
      'library@1': { getLikedSongIds, getLikedSongCount, getUserPlaylists }
    }
  };
}

export default function activate(folium) {
  folium.sources.register(
    createSource({
      call: (name, ...args) => folium.rpc.call(name, ...args),
      text: (key, params) => folium.i18n.key(key, params),
      error: (code, message, details) => folium.sources.error(code, message, details),
      pageStore: (id) => folium.sources.pageStore(id)
    })
  );
  return () => {
    songCache.clear();
    env = null;
    store = null;
  };
}
