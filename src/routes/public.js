const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const { getPublicPlugins, getOrderById, DATA_DIR, cancelExpiredOrders, ORDER_TTL } = require('../data/store');
const { compileStandalone } = require('../services/compiler');

// Se o pedido passou de 30 min pendente, cancela e volta pra compra
function maybeCancelAndRedirect(order, res) {
  if (!order) return false;
  if (order.status === 'pending') {
    const created = new Date(order.createdAt).getTime();
    if (Number.isFinite(created) && (Date.now() - created) > ORDER_TTL) {
      // marca como expired (não apaga o registro)
      cancelExpiredOrders().catch(() => {});
      return res.redirect(`/comprar/${encodeURIComponent(order.pluginId)}`);
    }
  }
  return false;
}

const compilerUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, path.join(__dirname, '../../uploads')),
    filename: (req, file, cb) => cb(null, 'cmp-' + Date.now() + '-' + Math.random().toString(16).slice(2) + path.extname(file.originalname || ''))
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 25 }
}).fields([
  { name: 'sma', maxCount: 1 },
  { name: 'incs', maxCount: 20 },
  { name: 'archive', maxCount: 1 }
]);

const AdmZip = require('adm-zip');

function isSafeExtractPath(baseDir, targetPath) {
  const base = path.resolve(baseDir);
  const target = path.resolve(targetPath);
  return target === base || target.startsWith(base + path.sep);
}

function cleanupFiles(files) {
  for (const f of files || []) {
    try { if (f && f.path && fs.existsSync(f.path)) fs.unlinkSync(f.path); } catch {}
  }
}

function cleanupDirs(dirs) {
  for (const d of dirs || []) {
    try { if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
}

function collectFilesFromDir(rootDir) {
  const out = [];
  const stack = [rootDir];
  while (stack.length) {
    const cur = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) out.push(full);
    }
  }
  return out;
}

async function extractArchiveEntries(archivePath, archiveName, destDir) {
  const lower = String(archiveName || '').toLowerCase();
  const entries = [];

  if (lower.endsWith('.zip')) {
    const zip = new AdmZip(archivePath);
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue;
      const name = String(entry.entryName || '').replace(/\\/g, '/');
      const base = path.posix.basename(name);
      if (!base || base === '.' || base === '..') continue;
      const dest = path.join(destDir, base);
      if (!isSafeExtractPath(destDir, dest)) {
        throw new Error('Arquivo inválido no pacote (path traversal).');
      }
      fs.writeFileSync(dest, entry.getData());
      entries.push({ name: base, path: dest });
    }
    return entries;
  }

  if (lower.endsWith('.rar')) {
    const { createExtractorFromData } = require('node-unrar-js');
    const data = fs.readFileSync(archivePath);
    const extractor = await createExtractorFromData({ data: Uint8Array.from(data).buffer });
    const extracted = extractor.extract();
    const files = [...extracted.files];
    for (const file of files) {
      if (file.fileHeader.flags.directory) continue;
      const name = String(file.fileHeader.name || '').replace(/\\/g, '/');
      const base = path.posix.basename(name);
      if (!base || base === '.' || base === '..') continue;
      const dest = path.join(destDir, base);
      if (!isSafeExtractPath(destDir, dest)) {
        throw new Error('Arquivo inválido no pacote (path traversal).');
      }
      const content = file.extraction ? Buffer.from(file.extraction) : Buffer.alloc(0);
      fs.writeFileSync(dest, content);
      entries.push({ name: base, path: dest });
    }
    return entries;
  }

  throw new Error('Formato de arquivo não suportado. Envie .zip ou .rar.');
}

function findMainSourceInDir(dir) {
  const files = collectFilesFromDir(dir);
  const smas = files.filter((p) => path.extname(p).toLowerCase() === '.sma');
  if (!smas.length) return null;
  // Prefer a .sma in the root, else the shortest relative path (closest to root)
  smas.sort((a, b) => {
    const ra = path.relative(dir, a);
    const rb = path.relative(dir, b);
    const da = ra.includes(path.sep) ? 1 : 0;
    const db = rb.includes(path.sep) ? 1 : 0;
    if (da !== db) return da - db;
    if (ra.length !== rb.length) return ra.length - rb.length;
    return ra.localeCompare(rb);
  });
  return smas[0];
}

function collectPluginDeps(pluginDir, mainSmaAbs) {
  const files = collectFilesFromDir(pluginDir);
  const mainBase = path.basename(mainSmaAbs).toLowerCase();
  const smaFiles = [];
  const incFiles = [];
  for (const abs of files) {
    const ext = path.extname(abs).toLowerCase();
    const base = path.basename(abs).toLowerCase();
    if (ext === '.sma') {
      if (base === mainBase) continue;
      smaFiles.push(abs);
    } else if (ext === '.inc') {
      incFiles.push(abs);
    }
  }
  return { smaFiles, incFiles };
}

// Compilador online
router.get('/compilador', (req, res) => {
  res.render('compilador', { error: null, success: null, output: null });
});

router.post('/compilador', (req, res) => {
  compilerUpload(req, res, async (err) => {
    if (err) {
      return res.render('compilador', { error: err.message, success: null, output: null });
    }

    const tmpDir = path.join(__dirname, '../../uploads');
    const workRoot = path.join(tmpDir, `compile-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const cleanupFilesList = [];
    const cleanupDirsList = [];
    const cleanup = () => { cleanupFiles(cleanupFilesList); cleanupDirs(cleanupDirsList); };

    const uploadedMain = req.files && req.files['sma'] ? req.files['sma'][0] : null;
    const uploadedIncs = (req.files && req.files['incs']) ? req.files['incs'] : [];
    const archiveFile = req.files && req.files['archive'] ? req.files['archive'][0] : null;
    if (uploadedMain) cleanupFilesList.push(uploadedMain);
    for (const f of uploadedIncs) cleanupFilesList.push(f);
    if (archiveFile) cleanupFilesList.push(archiveFile);

    if (!uploadedMain && !archiveFile) {
      cleanup();
      return res.render('compilador', { error: 'Selecione um arquivo .sma ou envie um .zip/.rar contendo o .sma.', success: null, output: null });
    }

    try {
      fs.mkdirSync(workRoot, { recursive: true });
      cleanupDirsList.push(workRoot);

      let mainSourcePath = null;
      let extraIncNames = [];
      const includeDirs = [workRoot];

      // 1) Se veio pacote .zip/.rar, extrai e detecta o .sma principal + .inc/.sma auxiliares
      if (archiveFile) {
        const archiveName = archiveFile.originalname || '';
        const lower = archiveName.toLowerCase();
        if (!lower.endsWith('.zip') && !lower.endsWith('.rar')) {
          cleanup();
          return res.render('compilador', { error: 'Formato de arquivo não suportado. Envie .zip ou .rar.', success: null, output: null });
        }
        const extractDir = path.join(workRoot, 'pkg');
        fs.mkdirSync(extractDir, { recursive: true });
        try {
          await extractArchiveEntries(archiveFile.path, archiveName, extractDir);
        } catch (e) {
          cleanup();
          return res.render('compilador', { error: e.message || 'Falha ao extrair o pacote.', success: null, output: null });
        }
        const mainFromArchive = findMainSourceInDir(extractDir);
        if (mainFromArchive) {
          // Copia tudo do pacote para workRoot (flat) para facilitar includes
          const all = collectFilesFromDir(extractDir);
          for (const abs of all) {
            const base = path.posix.basename(String(abs).replace(/\\/g, '/'));
            if (!base) continue;
            const dest = path.join(workRoot, base);
            if (!fs.existsSync(dest)) {
              try { fs.copyFileSync(abs, dest); } catch {}
            }
          }
          // Re-resolve main dentro do workRoot
          const mainBase = path.basename(mainFromArchive);
          const mainInWork = path.join(workRoot, mainBase);
          mainSourcePath = fs.existsSync(mainInWork) ? mainInWork : mainFromArchive;
          const deps = collectPluginDeps(extractDir, mainFromArchive);
          // Copia deps extras (incs/smas auxiliares) para workRoot
          for (const dep of [...deps.incFiles, ...deps.smaFiles]) {
            const base = path.posix.basename(String(dep).replace(/\\/g, '/'));
            const dest = path.join(workRoot, base);
            if (!fs.existsSync(dest)) {
              try { fs.copyFileSync(dep, dest); } catch {}
            }
            if (path.extname(base).toLowerCase() === '.inc') extraIncNames.push(base);
          }
        } else if (!uploadedMain) {
          cleanup();
          return res.render('compilador', { error: 'Nenhum arquivo .sma encontrado dentro do pacote.', success: null, output: null });
        }
      }

      // 2) Se veio .sma solto, ele tem prioridade como fonte principal
      if (uploadedMain) {
        const safeMain = path.basename(uploadedMain.originalname || 'plugin.sma').replace(/[^a-zA-Z0-9._-]/g, '_') || 'plugin.sma';
        const destMain = path.join(workRoot, safeMain);
        fs.copyFileSync(uploadedMain.path, destMain);
        mainSourcePath = destMain;
      }

      // 3) .inc enviados soltos (além dos do pacote)
      for (const inc of uploadedIncs) {
        const safeName = path.basename(inc.originalname || 'include.inc').replace(/[^a-zA-Z0-9._-]/g, '_') || 'include.inc';
        const dest = path.join(workRoot, safeName);
        if (!fs.existsSync(dest)) {
          fs.copyFileSync(inc.path, dest);
        }
        if (safeName.toLowerCase().endsWith('.inc')) extraIncNames.push(safeName);
      }

      // Dedup inc names
      extraIncNames = [...new Set(extraIncNames)];

      if (!mainSourcePath || !fs.existsSync(mainSourcePath)) {
        cleanup();
        return res.render('compilador', { error: 'Não foi possível localizar o arquivo .sma para compilar.', success: null, output: null });
      }

      const baseName = path.basename(mainSourcePath, path.extname(mainSourcePath)).replace(/[^a-zA-Z0-9_-]/g, '_') || 'plugin';
      const outName = `${baseName}-${Date.now()}.amxx`;
      const outPath = path.join(tmpDir, outName);

      const r = await compileStandalone(mainSourcePath, outPath, { includeDirs });

      // Limpa temporários (fonte/pacote/workdir). O .amxx compilado fica para download.
      cleanup();

      if (r.ok) {
        return res.render('compilador', {
          error: null,
          success: `Compilado com sucesso: ${r.name}`,
          output: r.output || '',
          download: `/compilador/download/${encodeURIComponent(outName)}`,
          downloadName: r.name
        });
      }

      return res.render('compilador', {
        error: 'Falha na compilação. Veja o log abaixo.',
        success: null,
        output: r.output || r.error || 'Erro desconhecido'
      });
    } catch (e) {
      cleanup();
      console.error('[COMPILADOR]', e);
      return res.render('compilador', { error: 'Erro interno ao compilar: ' + (e.message || e), success: null, output: null });
    }
  });
});

// Download do .amxx compilado (temporário)
router.get('/compilador/download/:file', (req, res) => {
  const tmpDir = path.join(__dirname, '../../uploads');
  const safe = path.basename(String(req.params.file || ''));
  if (!safe.endsWith('.amxx')) return res.status(400).send('Arquivo inválido.');
  const full = path.join(tmpDir, safe);
  if (!fs.existsSync(full)) return res.status(404).send('Arquivo não encontrado (pode ter expirado).');
  res.download(full, safe);
});

// Download público de plugin grátis
router.get('/download-gratis/:pluginId/:file', async (req, res) => {
  const { getPluginById } = require('../data/store');
  const plugin = await getPluginById(req.params.pluginId);
  if (!plugin || !plugin.isFree) return res.status(404).render('404');
  const extras = Array.isArray(plugin.freeFiles) ? plugin.freeFiles : [];
  const allFiles = [{ path: plugin.amxxPath, name: plugin.amxxName }, ...extras];
  const safe = path.basename(String(req.params.file || ''));
  const found = allFiles.find((f) => path.basename(String(f.path || '')) === safe);
  if (!found) return res.status(404).render('404');
  const DELIVERY_DIR_PUBLIC = path.join(DATA_DIR, 'delivery');
  const real = path.join(DELIVERY_DIR_PUBLIC, safe);
  if (!fs.existsSync(real)) return res.status(404).render('404');
  res.download(real, safe);
});

// Página inicial - lista de plugins
router.get('/', async (req, res) => {
  let plugins = await getPublicPlugins();
  // Esconde plugins que ainda não têm .amxx (evita compra quebrada).
  // Aceita: delivery/.data copiado, amxx materializado do banco (SOURCES_DIR) ou caminho salvo.
  const DELIVERY_DIR = path.join(DATA_DIR, 'delivery');
  const SOURCES_DIR = path.join(DATA_DIR, 'sources');
  plugins = (plugins || []).filter((p) => {
    if (p.isFree) return true; // grátis aparece mesmo sem amxx (usa freeFiles)
    const candidates = [
      p.amxxFile,
      p.amxxPath ? path.join(DELIVERY_DIR, path.basename(String(p.amxxPath))) : null,
      p.amxxPath && path.isAbsolute(String(p.amxxPath)) ? String(p.amxxPath) : null,
      p.id ? path.join(SOURCES_DIR, `${p.id}.amxx`) : null
    ].filter(Boolean);
    return candidates.some((f) => {
      try { return fs.existsSync(f); } catch { return false; }
    });
  });
  res.render('index', { plugins });
});

// Página de compra de um plugin
router.get('/comprar/:id', async (req, res) => {
  const { getPluginById } = require('../data/store');
  const plugin = await getPluginById(req.params.id);
  if (!plugin) return res.status(404).render('404');
  res.render('comprar', { plugin, mpPublicKey: process.env.MP_PUBLIC_KEY || '' });
});

// Retorno do Mercado Pago (back_urls.success)
router.get('/pagamento/sucesso', async (req, res) => {
  const { payment_id, external_reference } = req.query;
  if (external_reference) {
    return res.redirect(`/pedido/${encodeURIComponent(external_reference)}`);
  }
  res.redirect('/');
});

// Página do pedido (status / instrução)
router.get('/pedido/:id', async (req, res) => {
  await cancelExpiredOrders().catch(() => {});
  const order = await getOrderById(req.params.id);
  if (!order) return res.status(404).render('404');
  if (maybeCancelAndRedirect(order, res)) return;
  const { getPluginById } = require('../data/store');
  const plugin = await getPluginById(order.pluginId);
  const waitSeconds = (order.status === 'pending')
    ? Math.max(0, Math.ceil((new Date(order.createdAt).getTime() + ORDER_TTL - Date.now()) / 1000))
    : 0;
  res.render('pedido', { order, plugin, waitSeconds });
});

// Endpoint simples para o front consultar status
router.get('/api/order/:id/status', async (req, res) => {
  await cancelExpiredOrders().catch(() => {});
  const order = await getOrderById(req.params.id);
  if (!order) return res.status(404).json({ error: 'not_found' });
  const waitSeconds = (order.status === 'pending')
    ? Math.max(0, Math.ceil((new Date(order.createdAt).getTime() + ORDER_TTL - Date.now()) / 1000))
    : 0;
  res.json({ id: order.id, status: order.status, waitSeconds });
});

// Webhook / retorno do Mercado Pago: confirmação do pagamento
// Na prática, o MP confirma via webhook (server-to-server). Esta rota existe
// para compatibilidade e redireciona para a página do pedido.
router.get('/confirmar/:orderId', async (req, res) => {
  const order = await getOrderById(req.params.orderId);
  if (!order) return res.status(404).render('404');
  if (maybeCancelAndRedirect(order, res)) return;
  return res.redirect(`/pedido/${encodeURIComponent(order.id)}`);
});

// Download do .amxx (apenas pedido aprovado)
router.get('/download/:orderId', async (req, res) => {
  const order = await getOrderById(req.params.orderId);
  if (!order) return res.status(404).render('404');
  if (maybeCancelAndRedirect(order, res)) return;
  if (order.status !== 'approved') {
    return res.status(403).send('Pagamento ainda não confirmado. Volte em instantes.');
  }
  // Preferir o arquivo gravado no pedido (deliveryFile). Fallback: delivery/<pluginId>.amxx
  const DELIVERY_DIR = path.join(DATA_DIR, 'delivery');
  const file = order.deliveryFile || `${order.pluginId}.amxx`;
  const filePath = path.join(DELIVERY_DIR, file);
  if (!fs.existsSync(filePath)) return res.status(404).send('Arquivo não encontrado. Contate o administrador.');
  const name = order.deliveryName || file;
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  fs.createReadStream(filePath).pipe(res);
});

// Download de arquivo extra do pedido (só aprovado)
router.get('/download-extra/:orderId/:file', async (req, res) => {
  const order = await getOrderById(req.params.orderId);
  if (!order) return res.status(404).render('404');
  if (maybeCancelAndRedirect(order, res)) return;
  if (order.status !== 'approved') {
    return res.status(403).send('Pagamento ainda não confirmado. Volte em instantes.');
  }
  const DELIVERY_DIR = path.join(DATA_DIR, 'delivery');
  const safe = path.basename(String(req.params.file || ''));
  // O arquivo extra fica salvo no disco como "<safeName>" (prefixado no delivery)
  // Mas, por compatibilidade, também aceitamos o nome original.
  const extras = Array.isArray(order.deliveryExtras) ? order.deliveryExtras : [];
  const found = extras.find((e) => e && (e.path === safe || e.name === safe));
  if (!found) return res.status(404).send('Arquivo não encontrado.');
  const filePath = path.join(DELIVERY_DIR, found.path);
  if (!fs.existsSync(filePath)) return res.status(404).send('Arquivo não encontrado. Contate o administrador.');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${found.name || safe}"`);
  fs.createReadStream(filePath).pipe(res);
});

// Obrigado (página pós-compra)
router.get('/obrigado/:orderId', async (req, res) => {
  await cancelExpiredOrders().catch(() => {});
  let order = await getOrderById(req.params.orderId);
  if (!order) return res.status(404).render('404');
  if (maybeCancelAndRedirect(order, res)) return;

  // Fallback: se o usuário voltou do checkout e o webhook ainda não chegou,
  // consultamos o pagamento no Mercado Pago e processamos a aprovação.
  if (order.status === 'pending' && order.mpPaymentId && process.env.MP_ACCESS_TOKEN) {
    try {
      const { getPaymentStatus } = require('../services/mercadopago');
      const { processApprovedPayment } = require('../services/delivery');
      const payment = await getPaymentStatus(order.mpPaymentId);
      if (payment && payment.status === 'approved') {
        await processApprovedPayment(payment);
        order = await getOrderById(order.id);
      }
    } catch (e) {
      console.error('[Obrigado] Falha ao consultar pagamento:', e.message);
    }
  }

  res.render('obrigado', {
    order,
    waitSeconds: (order && order.status === 'pending')
      ? Math.max(0, Math.ceil((new Date(order.createdAt).getTime() + ORDER_TTL - Date.now()) / 1000))
      : 0
  });
});

// Pendente
router.get('/pendente/:orderId', async (req, res) => {
  await cancelExpiredOrders().catch(() => {});
  const order = await getOrderById(req.params.orderId);
  if (!order) return res.status(404).render('404');
  if (maybeCancelAndRedirect(order, res)) return;

  // Também tenta confirmar aqui (caso o usuário caia no pendente e depois aprove)
  if (order.status === 'pending' && order.mpPaymentId && process.env.MP_ACCESS_TOKEN) {
    try {
      const { getPaymentStatus } = require('../services/mercadopago');
      const { processApprovedPayment } = require('../services/delivery');
      const payment = await getPaymentStatus(order.mpPaymentId);
      if (payment && payment.status === 'approved') {
        await processApprovedPayment(payment);
        return res.redirect(`/pedido/${encodeURIComponent(order.id)}`);
      }
    } catch (e) {
      console.error('[Pendente] Falha ao consultar pagamento:', e.message);
    }
  }

  const waitSeconds = (order.status === 'pending')
    ? Math.max(0, Math.ceil((new Date(order.createdAt).getTime() + ORDER_TTL - Date.now()) / 1000))
    : 0;
  res.render('pendente', { order, waitSeconds });
});

// Meus pedidos (por e-mail)
router.get('/meus-pedidos', async (req, res) => {
  const email = String(req.query.email || '').trim().toLowerCase();
  if (!email) return res.render('meus-pedidos', { email: '', orders: null, error: null });
  const { getOrdersByEmail } = require('../data/store');
  const orders = await getOrdersByEmail(email);
  // Só mostra pedidos relevantes
  const filtered = (orders || []).filter(o => ['approved', 'pending'].includes(o.status));
  res.render('meus-pedidos', { email, orders: filtered, error: null });
});

// Sugestões
router.get('/sugestao', (req, res) => {
  res.render('sugestao', { success: null, error: null });
});

router.post('/sugestao', async (req, res) => {
  const nome = String(req.body?.nome || '').trim().slice(0, 60);
  const texto = String(req.body?.texto || '').trim();
  if (!nome) {
    return res.render('sugestao', { success: null, error: 'Informe seu nome.' });
  }
  if (texto.length < 5) {
    return res.render('sugestao', { success: null, error: 'Escreva uma sugestão com pelo menos 5 caracteres.' });
  }
  if (texto.length > 1000) {
    return res.render('sugestao', { success: null, error: 'Sugestão muito longa (máximo 1000 caracteres).' });
  }
  // Anti-spam simples: máximo 1 sugestão por IP a cada 30s (memória local)
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString();
  global.__sugRate = global.__sugRate || new Map();
  const now = Date.now();
  const last = global.__sugRate.get(ip) || 0;
  if (now - last < 30_000) {
    return res.render('sugestao', { success: null, error: 'Aguarde um pouco antes de enviar outra sugestão.' });
  }
  global.__sugRate.set(ip, now);

  const { addSuggestion } = require('../data/store');
  // Envia para Discord se configurado, senão salva localmente
  const suggestionWebhook = process.env.SUGGESTION_WEBHOOK_URL || '';
  if (suggestionWebhook) {
    try {
      const https = require('https');
      const url = new URL(suggestionWebhook);
      const body = JSON.stringify({
        embeds: [{
          title: '💡 Nova sugestão no site',
          color: 0x5865F2,
          fields: [
            { name: 'Nome', value: nome || 'Anônimo', inline: true },
            { name: 'Sugestão', value: texto }
          ],
          timestamp: new Date().toISOString()
        }]
      });
      await new Promise((resolve, reject) => {
        const r = https.request({
          hostname: url.hostname,
          path: url.pathname + url.search,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
        }, (resp) => { resp.resume(); resp.on('end', resolve); });
        r.on('error', reject);
        r.write(body);
        r.end();
      });
    } catch (e) {
      console.error('[SUGESTAO] Falha ao enviar para Discord:', e.message);
      await addSuggestion({ text: texto, author: nome }).catch(() => {});
    }
  } else {
    await addSuggestion({ text: texto, author: nome }).catch(() => {});
  }
  res.render('sugestao', {
    success: 'Sugestão enviada! Obrigado por ajudar a melhorar a loja.',
    error: null
  });
});

module.exports = router;
