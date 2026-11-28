'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const CAR_UA = 'Dalvik/2.1.0 (Linux; U; Android 8; feiyuos Build/xinshidai)';
const PC_CONFIG_CANDIDATES = [
  'C:\\ProgramData\\kuwodata\\kwmusic2013\\Conf\\user\\config.ini',
  process.env.ProgramData ? path.join(process.env.ProgramData, 'kuwodata', 'kwmusic2013', 'Conf', 'user', 'config.ini') : null,
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'kuwodata', 'kwmusic2013', 'Conf', 'user', 'config.ini') : null,
  path.join(os.homedir(), 'AppData', 'Roaming', 'kuwodata', 'kwmusic2013', 'Conf', 'user', 'config.ini')
].filter(Boolean);

const DEVICE_ID = crypto.randomBytes(8).toString('hex');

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
    const sid = pick('SessonID');
    if (uid && sid) return { uid, sid, nick: pick('KuWoTypeUserNick') };
  }
  return null;
}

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

module.exports = function activate(api) {
  api.log.info('酷我音源 main 启动，deviceId=' + DEVICE_ID);

  api.rpc.handle('fetch', async (url, options) => {
    const opts = options && typeof options === 'object' ? options : {};
    const res = await api.net.fetch(String(url), {
      method: opts.method || 'GET',
      headers: Object.assign({ 'User-Agent': CAR_UA }, opts.headers || {})
    });
    return { status: res.status, text: await res.text() };
  });

  api.rpc.handle('deviceId', async () => DEVICE_ID);

  api.rpc.handle('pcAuth', async () => {
    const found = readPcClient();
    if (!found) return { ok: false, message: '没找到电脑版酷我的登录信息（没装或没登录过）' };
    const check = await verify(api, found.uid, found.sid);
    return Object.assign({ ok: check.ok, message: check.message }, found);
  });

  api.rpc.handle('verify', async (uid, sid) => {
    if (!uid || !sid) return { ok: false, message: 'uid 和 sid 都要填' };
    return verify(api, String(uid), String(sid));
  });
};
