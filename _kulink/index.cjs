'use strict';
// 酷我音乐音源 —— main 入口（CommonJS）。
// 这里只做 client 做不了的事：发请求（Electron net，不受 CORS 限制、能读二进制）、
// 读电脑版酷我的登录态（要 fs）、把二维码图转成 data URL（client 拿不到二进制）。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const kw = require('./kwcrypt.cjs');
const master = require('./master.cjs');

const CAR_UA = 'Dalvik/2.1.0 (Linux; U; Android 8; feiyuos Build/xinshidai)';
const PC_CONFIG_CANDIDATES = [
  'C:\\ProgramData\\kuwodata\\kwmusic2013\\Conf\\user\\config.ini',
  process.env.ProgramData ? path.join(process.env.ProgramData, 'kuwodata', 'kwmusic2013', 'Conf', 'user', 'config.ini') : null,
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'kuwodata', 'kwmusic2013', 'Conf', 'user', 'config.ini') : null,
  path.join(os.homedir(), 'AppData', 'Roaming', 'kuwodata', 'kwmusic2013', 'Conf', 'user', 'config.ini')
].filter(Boolean);

/** 一台设备的标记：跟权限无关（实测随机值也能取流），每次装都不一样。 */
const DEVICE_ID = crypto.randomBytes(8).toString('hex');

/** 读电脑版酷我的 config.ini，拿到 uid/sid。没装或没登录返回 null。 */
function readPcClient() {
  for (const file of PC_CONFIG_CANDIDATES) {
    let text;
    try {
      text = fs.readFileSync(file, 'latin1');
    } catch {
      continue;
    }
    const pick = (key) => {
      const m = text.match(new RegExp('^' + key + '\\s*=\\s*(.*?)\\s*$', 'm'));
      return m ? m[1] : '';
    };
    const uid = pick('NetID');
    const sid = pick('SessonID'); // 酷我自己的拼写就是 SessonID
    if (uid && sid) {
      let mtime = 0;
      try {
        mtime = fs.statSync(file).mtimeMs;
      } catch {
        mtime = 0;
      }
      return {
        uid,
        sid,
        nick: pick('KuWoTypeUserNick'),
        loginType: pick('LoginTabType'),
        savedAt: mtime,
        file
      };
    }
  }
  return null;
}

/** 用 loginserver 验一次 uid/sid 是否还有效。 */
async function verify(api, uid, sid) {
  const url =
    'http://loginserver.kuwo.cn/u.s?type=new_validate_ext' +
    '&uid=' + encodeURIComponent(uid) +
    '&sid=' + encodeURIComponent(sid) +
    '&dev_id=' + DEVICE_ID +
    '&req_enc=utf8&res_enc=utf8';
  try {
    const res = await api.net.fetch(url, { method: 'GET', headers: { 'User-Agent': CAR_UA } });
    const data = JSON.parse(await res.text());
    if (data.msg === 'Login_OK' || data.result === 'ok') return { ok: true, message: '登录有效' };
    return { ok: false, message: String(data.msg || data.result || '登录已失效') };
  } catch (error) {
    return { ok: false, message: '验证失败：' + (error && error.message ? error.message : String(error)) };
  }
}


// ── 短信登录（用手机客户端那套 US_NEW 接口，不需要图形验证码）────────────
const SM_UA = 'Dalvik/2.1.0 (Linux; U; Android 12; PJB110 Build/SKQ1)';
const US_NEW = 'http://ar.i.kuwo.cn/US_NEW/kuwo';
const SM_SRC = 'kwplayer_ar_11.3.2.0';
const SM_VER = '11.3.2.0';

function md5u(value) {
  return crypto.createHash('md5').update(String(value), 'utf8').digest('hex').toUpperCase();
}

/** 短信接口的 secret：md5( md5("imbadboy@!153") + md5(mobile+type+tm) )，全大写 */
function smSecret(mobile, type, tm) {
  return md5u(md5u('imbadboy@!153') + md5u(mobile + type + tm));
}

/** 手机端登录接口的公共参数（sx = 13 位时间戳的前 8 位） */
function smCommon(mobile, type, tm) {
  const sx = String(tm).slice(0, 8);
  return 'mobile=' + mobile + '&type=' + type + '&tm=' + tm + '&secret=' + smSecret(mobile, type, tm) +
    '&src=' + SM_SRC + '&version=' + SM_VER + '&dev_id=' + DEVICE_ID + '&user=0' +
    '&dev_name=PJB110&devType=PJB110&sx=' + sx + '&from=android&devResolution=900*1600';
}

/** 验证码登录的明文：mobile/code/type/tm + h() 尾部（对应 Lfr/f;->r(...) + h(...)，不含 secret） */
function loginCommon(mobile, code, type, tm) {
  const sx = String(tm).slice(0, 8);
  return 'mobile=' + mobile + '&code=' + code + '&type=' + type + '&tm=' + tm +
    '&src=' + SM_SRC + '&version=' + SM_VER + '&dev_id=' + DEVICE_ID + '&user=0' +
    '&dev_name=PJB110&devType=PJB110&sx=' + sx + '&from=android&devResolution=900*1600';
}

async function usNewPost(api, pathname, plain) {
  const q = kw.qLogin(plain);
  const url = US_NEW + pathname + '?f=ar&q=' + encodeURIComponent(q);
  const res = await api.net.fetch(url, { headers: { 'User-Agent': SM_UA } });
  const text = String((await res.text()) || '');
  return { status: res.status, text };
}

module.exports = function activate(api) {
  api.log.info('酷我音源 main 启动，deviceId=' + DEVICE_ID);

  // client → main 的统一请求口。client 侧所有网络都走它：Electron net 不受 CORS 限制，
  // 也能拿二进制（二维码要）。
  api.rpc.handle('fetch', async (url, options) => {
    const opts = options && typeof options === 'object' ? options : {};
    const headers = Object.assign({ 'User-Agent': CAR_UA }, opts.headers || {});
    const res = await api.net.fetch(String(url), {
      method: opts.method || 'GET',
      headers,
      ...(opts.body === undefined ? {} : { body: opts.body })
    });
    if (opts.binary === true) {
      const buf = Buffer.from(await res.arrayBuffer());
      return {
        status: res.status,
        headers: { 'content-type': res.headers.get('content-type') || '' },
        base64: buf.toString('base64'),
        bytes: buf.length
      };
    }
    return { status: res.status, text: await res.text() };
  });

  // 设备标识（所有请求里的 user / android_id）
  api.rpc.handle('deviceId', async () => DEVICE_ID);

  // 电脑版酷我的登录态
  api.rpc.handle('sendSms', async (mobile) => {
    const m = String(mobile || '').trim();
    if (!/^\d{6,15}$/.test(m)) return { ok: false, message: '手机号不对' };
    const tm = Date.now();
    const r = await usNewPost(api, '/send_sms', smCommon(m, 4, tm));
    // 响应是酷我私有加密（解不开），只能按 HTTP 状态判断有没有发出去
    api.log.info('sendSms -> ' + r.status + ' len=' + r.text.length);
    return { ok: r.status === 200, status: r.status, tm, len: r.text.length };
  });

  api.rpc.handle('smsLogin', async (mobile, code, tm) => {
    const m = String(mobile || '').trim();
    const c = String(code || '').trim();
    if (!m || !c) return { ok: false, message: '手机号或验证码为空' };
    const t = tm || Date.now();
    const plain = loginCommon(m, encodeURIComponent(c), 4, t);
    const r = await usNewPost(api, '/verify/verify-sms-code', plain);
    api.log.info('smsLogin -> status=' + r.status + ' len=' + r.text.length + ' head=' + String(r.text || '').slice(0, 48));
    // 响应一般是密文，先看有没有明文片段能直接捞出 uid/sid
    const text = String(r.text || '');
    const uidMatch = text.match(/(?:uid|userid|user_id|netid|net_id)["'=:\s]+([0-9]{5,12})/i);
    const sidMatch = text.match(/(?:sid|session|sessionid|session_id)["'=:\s]+([0-9a-zA-Z]{6,})/i);
    if (uidMatch && sidMatch) {
      return { ok: true, status: r.status, auth: { uid: uidMatch[1], sid: sidMatch[1] } };
    }
    return {
      ok: false,
      status: r.status,
      message: '酷我登录响应是私有加密的（' + text.length + ' 字符），解不出 uid/sid',
      text: text.slice(0, 200)
    };
  });

  api.rpc.handle('pcAuth', async () => {
    const found = readPcClient();
    if (!found) return { ok: false, message: '没找到电脑版酷我的登录信息（没装或没登录过）' };
    const check = await verify(api, found.uid, found.sid);
    return Object.assign({ ok: check.ok, message: check.message }, found);
  });

  // 电脑版酷我本地的「我喜欢听」歌单（.pl 文件，XML，GBK）
  api.rpc.handle('localLikes', async () => {
    const roots = [
      'C:\\ProgramData\\kuwodata\\kwmusic2013',
      path.join(process.env.ProgramData || 'C:\\ProgramData', 'kuwodata', 'kwmusic2013'),
      path.join(os.homedir(), 'AppData', 'Roaming', 'kuwodata', 'kwmusic2013')
    ];
    for (const root of roots) {
      const base = path.join(root, 'ModuleData', 'ModPlayList', 'CloudList');
      let phones = [];
      try {
        phones = fs.readdirSync(base).filter((d) => /^\d{6,15}$/.test(d));
      } catch (error) {
        continue;
      }
      for (const phone of phones) {
        const file = path.join(base, phone, '播放列表-列表组2-我喜欢听.pl');
        let text = '';
        try {
          text = fs.readFileSync(file, 'latin1');
        } catch (error) {
          continue;
        }
        const ids = [];
        const re = /musicrid="MUSIC_(\d+)"/g;
        let m;
        while ((m = re.exec(text))) ids.push(m[1]);
        if (ids.length) {
          api.log.info('读到电脑版酷我「我喜欢听」' + ids.length + ' 首');
          return { ok: true, count: ids.length, ids, file };
        }
      }
    }
    return { ok: false, message: '没找到电脑版酷我的「我喜欢听」歌单（要先装电脑版酷我并登录）' };
  });

  // 校验一组 uid/sid
  api.rpc.handle('verify', async (uid, sid) => {
    if (!uid || !sid) return { ok: false, message: 'uid 和 sid 都要填' };
    return verify(api, String(uid), String(sid));
  });

  // ── 至臻母带（mflac）──────────────────────────────────────────────────────
  // 解密后的 FLAC 放在宿主给的缓存目录（mods-cache/<id>），再通过 api.media
  // 以 folia-mod://kuwo-music/_media/master/<文件> 提供带 Range 的本地 URL 给播放器。
  api.media.serve('master', ({ path: rel }) => {
    const name = path.basename(String(rel || ''));
    if (!/^master-\d+\.flac$/.test(name)) return null;
    const file = path.join(api.cache.dir(), name);
    try {
      if (!fs.statSync(file).isFile()) return null;
    } catch {
      return null;
    }
    return { file, contentType: 'audio/flac' };
  });

  // 缓存最多保留 8 首母带（每首 100~400MB）
  const pruneMaster = (dir) => {
    try {
      const files = fs.readdirSync(dir).filter((n) => /^master-\d+\.flac$/.test(n));
      if (files.length <= 8) return;
      const list = files
        .map((n) => ({ n, mtime: fs.statSync(path.join(dir, n)).mtimeMs }))
        .sort((a, b) => a.mtime - b.mtime);
      for (const old of list.slice(0, files.length - 8)) {
        for (const f of [old.n, old.n + '.json']) {
          try {

            fs.unlinkSync(path.join(dir, f));
          } catch {
            /* 忽略 */
          }
        }
      }
    } catch {
      /* 清理失败不影响播放 */
    }
  };

  const masterJobs = new Map(); // rid → Promise（同一首并发只解一次）

  api.rpc.handle('prepareMaster', async (rid, srcUrl, ekey) => {
    const id = String(rid || '').trim();
    if (!/^\d{2,12}$/.test(id)) throw new Error('rid 不对');
    const url = String(srcUrl || '');
    if (!/^https?:\/\//i.test(url)) throw new Error('音频地址不对');
    const ekeyText = String(ekey || '').trim();
    if (!ekeyText) throw new Error('没有 ekey');
    const keyHash = crypto.createHash('sha1').update(ekeyText).digest('hex').slice(0, 12);
    const dir = api.cache.dir();
    fs.mkdirSync(dir, { recursive: true });
    const name = 'master-' + id + '.flac';
    const finalPath = path.join(dir, name);
    const metaPath = finalPath + '.json';
    const mediaUrl = api.media.url('master', name);
    // 命中缓存（同一份 ekey → 同一个文件）直接返回
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (meta && meta.keyHash === keyHash && fs.statSync(finalPath).size > 0) {
        return { url: mediaUrl, bytes: fs.statSync(finalPath).size, cached: true };
      }
    } catch {
      /* 没缓存或缓存不匹配 */
    }
    const running = masterJobs.get(id);
    if (running) return running;
    const tmpPath = path.join(dir, 'master-' + id + '.part.mflac');
    const job = (async () => {
      try {
        const { key } = master.deriveKey(ekeyText);
        api.log.info('母带开始下载 rid=' + id);
        const bytes = await master.downloadToFile((u, init) => api.net.fetch(u, init), url, tmpPath);
        await master.decryptFile(tmpPath, finalPath, key);
        await master.verifyFlac(finalPath);
        fs.writeFileSync(metaPath, JSON.stringify({ keyHash, bytes, at: Date.now() }));
        pruneMaster(dir);
        api.log.info('母带解密完成 rid=' + id + ' bytes=' + bytes);
        return { url: mediaUrl, bytes, cached: false };
      } finally {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          /* 忽略 */
        }
      }
    })();
    masterJobs.set(id, job);
    try {
      return await job;
    } finally {
      if (masterJobs.get(id) === job) masterJobs.delete(id);
    }
  });
};
