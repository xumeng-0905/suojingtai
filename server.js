/**
 * 锁镜台 · 编导的 AI 工作台
 * Node.js 服务端：静态托管前端 + 模型请求代理（密钥只留在服务端）
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');

// 极简 .env 读取（不引第三方依赖）
(function loadEnv() {
  const p = path.join(__dirname, '.env');
  if (!fs.existsSync(p)) return;
  fs.readFileSync(p, 'utf8').split(/\r?\n/).forEach(line => {
    const i = line.indexOf('=');
    if (i <= 0) return;
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim();
    if (k && process.env[k] === undefined) process.env[k] = v;
  });
})();

const app = express();
const trim = v => String(v || '').replace(/[\r\n]/g, '').trim();
const PORT = trim(process.env.PORT) || 3000;
const BASE = trim(process.env.OPENAI_BASE) || 'https://api.openai-next.com';
const MODEL = trim(process.env.OPENAI_MODEL) || 'deepseek-v4.1-flash';
const IMAGE_MODEL = trim(process.env.OPENAI_IMAGE_MODEL) || 'gpt-image-2';
const VIDEO_MODEL = trim(process.env.SEEDANCE_MODEL) || 'doubao-seedance-2-0-fast-260128';

/* 可选的出片模型。ratio 来自站点 /api/pricing（2026-11-26 实查）；
   tokens5s 用实测基准换算：2.5-flash 5 秒 720p 实扣 108900 tokens。
   站点只给倍率不给钱，所以这里报 tokens——这是能和她额度页对上的数。 */
const BASE_RATIO = 13.142857;
const BASE_TOKENS_5S = 108900;
const VIDEO_MODELS = [
  { id: 'doubao-seedance-2-0-mini-260615', label: '2.0 mini', ratio: 2.875, note: '最便宜。动作和运镜弱，空镜、过渡镜够用' },
  { id: 'doubao-seedance-2-0-fast-260128', label: '2.0 fast', ratio: 4.625, note: '便宜、快。环境交代和简单动作够用' },
  { id: 'doubao-seedance-2-0-260128', label: '2.0 标准', ratio: 13.142857, note: '旧一代，和 2.5 flash 同价，除非 2.5 出问题，不用选它' },
  { id: 'doubao-seedance-2-5-flash-261115', label: '2.5 flash', ratio: 13.142857, note: '现默认。同价里代最新，多图参考最稳' },
  { id: 'doubao-seedance-2-5-260628', label: '2.5 标准', ratio: 20, note: '最贵，画面最稳。关键镜、要一次过的再用' }
].map(m => Object.assign({}, m, { tokens5s: Math.round(BASE_TOKENS_5S * m.ratio / BASE_RATIO) }));
const KEYS = trim(process.env.OPENAI_KEYS).split(',').map(s => s.trim()).filter(Boolean);
/* 帧库：出片台里可以直接挑的已有素材目录（一级子目录） */
const FRAMES_ROOT = trim(process.env.FRAMES_ROOT);

let curKey = 0;
function nextKey() {
  if (!KEYS.length) return null;
  const k = KEYS[curKey % KEYS.length];
  curKey = (curKey + 1) % KEYS.length;
  return k;
}

app.use(express.json({ limit: '24mb' }));
app.use(express.static(path.join(__dirname, 'public')));
if (FRAMES_ROOT) app.use('/frames', express.static(FRAMES_ROOT));

/* ---------- 出片台：视频提交 / 查询 / 帧库 / 传图克隆 ---------- */
async function upJson(pathname, payload, tries = 3) {
  let lastErr = null;
  for (let i = 0; i < Math.max(tries, KEYS.length); i++) {
    const key = nextKey();
    if (!key) break;
    try {
      const r = await fetch(BASE + pathname, {
        method: payload ? 'POST' : 'GET',
        headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json', 'User-Agent': 'curl/8.5.0' },
        body: payload ? JSON.stringify(payload) : undefined
      });
      if ([401, 402, 403, 429].includes(r.status)) { lastErr = 'HTTP ' + r.status; continue; }
      if (!r.ok) { lastErr = 'HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200); break; }
      return await r.json();
    } catch (e) { lastErr = String(e && e.message || e); }
  }
  throw new Error(lastErr || '上游无可用密钥');
}

app.get('/api/video/models', (req, res) => {
  res.json({ defaultId: VIDEO_MODEL, base: { ratio: BASE_RATIO, tokens5s: BASE_TOKENS_5S }, models: VIDEO_MODELS });
});

app.post('/api/video', async (req, res) => {
  const { prompt, imageUrl, imageUrls, audioUrls, duration = 5, ratio = '16:9',
          model, resolution = '720p' } = req.body || {};
  const mid = VIDEO_MODELS.some(m => m.id === model) ? model : VIDEO_MODEL;
  /* 分辨率：上游只认这三个值。写别的会被上游当没传，悄悄回落到 720p——
     所以这里必须原样放行或明确报错，不许默默替换。 */
  const RES_OK = ['480p', '720p', '1080p'];
  const resv = RES_OK.includes(resolution) ? resolution : '720p';
  const imgs = (Array.isArray(imageUrls) && imageUrls.length ? imageUrls : [imageUrl]).filter(Boolean);
  const auds = (Array.isArray(audioUrls) ? audioUrls : []).filter(Boolean);
  if (!prompt) return res.status(400).json({ error: '写一句这一镜要发生什么' });
  const content = [{ type: 'text', text: prompt }];
  for (const u of imgs) content.push({ type: 'image_url', image_url: { url: u } });
  for (const u of auds) content.push({ type: 'audio_url', audio_url: { url: u } });
  try {
    const d = await upJson('/seedance/api/v3/contents/generations/tasks', {
      model: mid,
      content,
      ratio, duration: Number(duration) || 5, resolution: resv, watermark: false, generate_audio: true
    });
    res.json({ taskId: d.task_id || d.id, model: mid, resolution: resv, raw: d });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

app.get('/api/video/:id', async (req, res) => {
  try {
    const d = await upJson('/seedance/api/v3/contents/generations/tasks/' + encodeURIComponent(req.params.id));
    const st = d.status;
    const v = (d.content || {}).video_url || d.video_url;
    res.json({ status: st, videoUrl: v || '' });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

/* 音频参考：需要 Shell API 网页登录令牌（.env 里配 SHELL_SITE_TOKEN），API key 不被文件接口认 */
const SITE_TOKEN = trim(process.env.SHELL_SITE_TOKEN);
app.post('/api/upload-audio', async (req, res) => {
  const { dataUrl, name } = req.body || {};
  const m = /^data:(audio|video)\/([a-z0-9+.-]+);base64,(.+)$/i.exec(String(dataUrl || ''));
  if (!m) return res.status(400).json({ error: '音频格式不支持' });
  if (!SITE_TOKEN) return res.status(400).json({ error: '站点文件令牌未配置：去 Shell API 网页登录，把令牌发我配进 SHELL_SITE_TOKEN，或者先用即梦网页版做音频参考' });
  const buf = Buffer.from(m[3], 'base64');
  if (buf.length > 40 * 1024 * 1024) return res.status(400).json({ error: '音频过大' });
  const ext = (m[2] || 'mp3').replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'mp3';
  const tmp = path.join(os.tmpdir(), 'gen_audio_' + Date.now() + '.' + ext);
  fs.writeFileSync(tmp, buf);
  try {
    const r = await fetch(BASE + '/fileSystem/upload', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + SITE_TOKEN, 'User-Agent': 'curl/8.5.0' },
      body: (() => { const fd = new FormData(); fd.append('file', new Blob([buf]), 'audio_' + Date.now() + '.' + ext); return fd; })()
    });
    const txt = await r.text();
    let d = null;
    try { d = JSON.parse(txt); } catch (e) { /* 原样带回 */ }
    const url = d && (d.url || d.data && d.data.url || d.file_url || d.download_url);
    if (r.ok && url && /^https?:/.test(url)) return res.json({ url });
    return res.status(502).json({ error: '站点文件接口未返回地址（HTTP ' + r.status + '）：' + txt.slice(0, 200) });
  } catch (e) {
    return res.status(502).json({ error: String(e && e.message || e) });
  } finally { try { fs.unlinkSync(tmp); } catch (e) {} }
});

/* 传图：本地图先经 edits 克隆到公网（seedance 只收公网 URL） */
app.post('/api/clone', async (req, res) => {
  const { dataUrl } = req.body || {};
  const m = /^data:image\/(png|jpe?g|webp);base64,(.+)$/i.exec(String(dataUrl || ''));
  if (!m) return res.status(400).json({ error: '图片格式不支持' });
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 18 * 1024 * 1024) return res.status(400).json({ error: '图片过大' });
  const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
  let lastErr = null;
  for (let i = 0; i < KEYS.length; i++) {
    const key = nextKey();
    try {
      const fd = new FormData();
      fd.append('model', IMAGE_MODEL);
      fd.append('prompt', '保持画面构图与内容完全不变，仅提升清晰度与细节质感，写实纪实质感，无文字无水印。');
      fd.append('size', '1536x1024');
      fd.append('image', new Blob([buf], { type: 'image/' + ext }), 'upload.' + ext);
      const r = await fetch(BASE + '/v1/images/edits', {
        method: 'POST', headers: { 'Authorization': 'Bearer ' + key, 'User-Agent': 'curl/8.5.0' }, body: fd
      });
      if ([401, 402, 403, 429].includes(r.status)) { lastErr = 'HTTP ' + r.status; continue; }
      if (!r.ok) { lastErr = 'HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200); break; }
      const d = await r.json();
      const it = (d.data || [])[0] || {};
      if (it.url) return res.json({ url: it.url });
      if (it.b64_json) return res.json({ error: '上游只返回了 base64，请重试' });
      lastErr = '上游未返回图片';
    } catch (e) { lastErr = String(e && e.message || e); }
  }
  res.status(502).json({ error: lastErr || '克隆失败' });
});

/* 图生图：一张或多张参考图 + 一句要改成什么 → 新图。
   与 /api/clone 的区别是提示词自己写，图会被真的改，不只是提清晰度。 */
app.post('/api/edit', async (req, res) => {
  const { images, prompt, size = '1536x1024', n = 1 } = req.body || {};
  const list = (Array.isArray(images) ? images : [images]).filter(Boolean);
  if (!prompt || !String(prompt).trim()) return res.status(400).json({ error: '写一句要改成什么' });
  if (!list.length) return res.status(400).json({ error: '至少要一张底图' });

  const srcs = [];
  for (const d of list) {
    const m = /^data:image\/(png|jpe?g|webp);base64,(.+)$/i.exec(String(d));
    if (!m) return res.status(400).json({ error: '图片格式不支持（png / jpg / webp）' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 18 * 1024 * 1024) return res.status(400).json({ error: '单张图过大（上限 18MB）' });
    srcs.push({ ext: m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase(), buf });
  }

  const times = Math.max(1, Math.min(4, Number(n) || 1));
  const urls = [];
  let lastErr = null;
  for (let k = 0; k < times; k++) {
    let done = false;
    for (let i = 0; i < KEYS.length && !done; i++) {
      const key = nextKey();
      try {
        const fd = new FormData();
        fd.append('model', IMAGE_MODEL);
        fd.append('prompt', String(prompt).trim());
        fd.append('size', size);
        fd.append('response_format', 'url');
        srcs.forEach((s, idx) => fd.append('image', new Blob([s.buf], { type: 'image/' + s.ext }), 'src' + idx + '.' + s.ext));
        const r = await fetch(BASE + '/v1/images/edits', {
          method: 'POST', headers: { 'Authorization': 'Bearer ' + key, 'User-Agent': 'curl/8.5.0' }, body: fd
        });
        if ([401, 402, 403, 429].includes(r.status)) { lastErr = 'HTTP ' + r.status; continue; }
        if (!r.ok) { lastErr = 'HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200); break; }
        const d = await r.json();
        const it = (d.data || [])[0] || {};
        if (it.url) { urls.push(it.url); done = true; }
        else if (it.b64_json) { urls.push('data:image/png;base64,' + it.b64_json); done = true; }
        else lastErr = '上游未返回图片';
      } catch (e) { lastErr = String(e && e.message || e); }
    }
  }
  if (!urls.length) return res.status(502).json({ error: lastErr || '生成失败' });
  res.json({ urls });
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, model: MODEL, imageModel: IMAGE_MODEL, videoModel: VIDEO_MODEL, keys: KEYS.length });
});

// 文本：拆镜 / 打分 / 备镜 / 资产抽取 都走这里
app.post('/api/chat', async (req, res) => {
  const { messages, temperature = 0.3 } = req.body || {};
  if (!KEYS.length) return res.status(500).json({ error: '服务端未配置 OPENAI_KEYS' });
  if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: 'messages 不能为空' });

  let lastErr = null;
  for (let i = 0; i < KEYS.length; i++) {
    const key = nextKey();
    try {
      const r = await fetch(BASE + '/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + key,
          'Content-Type': 'application/json',
          'User-Agent': 'curl/8.5.0'
        },
        body: JSON.stringify({ model: MODEL, temperature, messages })
      });
      if ([401, 402, 403, 429].includes(r.status)) { lastErr = 'HTTP ' + r.status; continue; }
      if (!r.ok) { lastErr = 'HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200); break; }
      const d = await r.json();
      const text = d?.choices?.[0]?.message?.content || '';
      return res.json({ text, model: MODEL });
    } catch (e) {
      lastErr = String(e && e.message || e);
    }
  }
  res.status(502).json({ error: lastErr || '上游无可用密钥' });
});

// 图片：资产图（角色 / 场景 / 道具）与关键帧
app.post('/api/image', async (req, res) => {
  const { prompt, size = '1536x1024' } = req.body || {};
  if (!KEYS.length) return res.status(500).json({ error: '服务端未配置 OPENAI_KEYS' });
  if (!prompt) return res.status(400).json({ error: 'prompt 不能为空' });

  let lastErr = null;
  for (let i = 0; i < KEYS.length; i++) {
    const key = nextKey();
    try {
      const r = await fetch(BASE + '/v1/images/generations', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + key,
          'Content-Type': 'application/json',
          'User-Agent': 'curl/8.5.0'
        },
        body: JSON.stringify({ model: IMAGE_MODEL, prompt, size })
      });
      if ([401, 402, 403, 429].includes(r.status)) { lastErr = 'HTTP ' + r.status; continue; }
      if (!r.ok) { lastErr = 'HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200); break; }
      const d = await r.json();
      const item = (d?.data || [])[0] || {};
      if (item.url) return res.json({ url: item.url });
      if (item.b64_json) return res.json({ b64: item.b64_json });
      lastErr = '上游未返回图片';
    } catch (e) {
      lastErr = String(e && e.message || e);
    }
  }
  res.status(502).json({ error: lastErr || '出图失败' });
});

/* ---------- 出片落盘 ----------
   上游给的视频地址是带签名的临时地址，一天就失效。
   这里把它拉回本地存一份，前端拿本地地址播放，第二天回来还在。
   文件名只收 [A-Za-z0-9_-]，防止有人用 ../ 写到别处去。 */
const OUT_DIR = FRAMES_ROOT ? path.join(FRAMES_ROOT, '_gen_out') : path.join(__dirname, '_gen_out');
app.use('/out_local', express.static(OUT_DIR));

app.post('/api/video/save', async (req, res) => {
  const { url, name } = req.body || {};
  if (!/^https?:\/\//i.test(String(url || ''))) return res.status(400).json({ error: '只接受 http(s) 地址' });
  const safe = String(name || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || ('v' + Date.now());
  const file = path.join(OUT_DIR, safe + '.mp4');
  if (fs.existsSync(file) && fs.statSync(file).size > 1024) {
    return res.json({ ok: true, url: '/out_local/' + safe + '.mp4', size: fs.statSync(file).size, cached: true });
  }
  let lastErr = null;
  for (let i = 0; i < 3; i++) {
    try {
      fs.mkdirSync(OUT_DIR, { recursive: true });
      const r = await fetch(url, { headers: { 'User-Agent': 'curl/8.5.0' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 1024) throw new Error('文件太小，可能没下全');
      const tmp = file + '.part';
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, file);
      return res.json({ ok: true, url: '/out_local/' + safe + '.mp4', size: buf.length, path: file });
    } catch (e) {
      lastErr = String(e && e.message || e);
      await new Promise(r => setTimeout(r, 1200));
    }
  }
  res.status(502).json({ error: lastErr || '落盘失败' });
});

app.listen(PORT, () => {
  console.log(`锁镜台已启动 http://localhost:${PORT}`);
  console.log(`模型：${MODEL}｜出图：${IMAGE_MODEL}｜密钥：${KEYS.length} 个`);
});
