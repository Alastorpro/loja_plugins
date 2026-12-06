const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { v4: uuidv4 } = require('uuid');
const AdmZip = require('adm-zip');

const store = require('../data/store');
const { prepareSource } = require('../services/compiler');

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin';

function isSafeExtractPath(baseDir, entryName) {
  const base = path.resolve(baseDir);
  const target = path.resolve(baseDir, entryName);
  return target === base || target.startsWith(base + path.sep);
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, out);
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

function pickMainSma(files, pkgBase) {
  const smas = files.filter((f) => f.toLowerCase().endsWith('.sma'));
  if (!smas.length) return null;
  const base = (pkgBase || '').toLowerCase();
  const exact = smas.find((f) => path.basename(f, '.sma').toLowerCase() === base);
  if (exact) return exact;
  const root = smas.find((f) => !path.relative(path.dirname(f), f).includes(path.sep) && path.dirname(f));
  // prefer shortest path (closest to root)
  smas.sort((a, b) => a.split(path.sep).length - b.split(path.sep).length || a.length - b.length);
  return smas[0];
}

async function extractPluginPackage(pkgPath, outDir) {
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  const ext = path.extname(pkgPath).toLowerCase();
  if (ext === '.zip') {
    const zip = new AdmZip(pkgPath);
    for (const entry of zip.getEntries()) {
      const name = entry.entryName.replace(/\\/g, '/');
      if (!name || name.endsWith('/')) continue;
      if (!isSafeExtractPath(outDir, name)) throw new Error('Pacote contém caminho inválido.');
      const dest = path.resolve(outDir, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, entry.getData());
    }
  } else if (ext === '.rar') {
    const extractor = await createExtractorFromFile({ filepath: pkgPath, targetPath: outDir });
    const extracted = await extractor.extract();
    const files = [...extracted.files].map((f) => (f && f.fileHeader ? f.fileHeader.name : '')).filter(Boolean);
    for (const name of files) {
      const norm = String(name).replace(/\\/g, '/');
      if (!isSafeExtractPath(outDir, norm)) {
        try { fs.rmSync(outDir, { recursive: true, force: true }); } catch (e) {}
        throw new Error('Pacote contém caminho inválido.');
      }
    }
  } else {
    throw new Error('Pacote inválido. Envie .zip ou .rar.');
  }
  const files = walkFiles(outDir);
  return {
    sma: pickMainSma(files, path.basename(pkgPath, ext)),
    amxxs: files.filter((f) => f.toLowerCase().endsWith('.amxx')),
    files
  };
}

// ===== Upload de .sma e/ou .amxx pronto =====
async function extractRar(archivePath, destDir) {
  const { createExtractorFromData } = require('node-unrar-js');
  const data = fs.readFileSync(archivePath);
  const extractor = await createExtractorFromData({ data: Uint8Array.from(data).buffer });
  const extracted = extractor.extract();
  const files = [...extracted.files];
  for (const file of files) {
    if (file.fileHeader.flags.directory) continue;
    const name = String(file.fileHeader.name || '').replace(/\\/g, '/');
    if (!name || name.endsWith('/')) continue;
    const dest = path.resolve(destDir, name);
    if (!isSafeExtractPath(destDir, dest)) {
      throw new Error('Arquivo inv?lido no pacote (path traversal).');
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const content = file.extraction ? Buffer.from(file.extraction) : Buffer.alloc(0);
    fs.writeFileSync(dest, content);
  }
}

async function extractPluginPackage(archivePath, destDir) {
  const ext = path.extname(archivePath).toLowerCase();
  if (ext === '.zip') {
    const zip = new AdmZip(archivePath);
    zip.extractAllTo(destDir, true);
  } else if (ext === '.rar') {
    await extractRar(archivePath, destDir);
  } else {
    throw new Error('Formato de pacote n?o suportado.');
  }
  return walkFiles(destDir).filter((p) => fs.statSync(p).isFile());
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = path.join(store.DATA_DIR, 'sources');
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      cb(null, uuidv4() + path.extname(file.originalname));
    }
  }),
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (file.fieldname === 'sma' && ext !== '.sma') return cb(new Error('O arquivo .sma deve ter extensão .sma.'));
    if (file.fieldname === 'amxx' && ext !== '.amxx') return cb(new Error('O arquivo .amxx deve ter extensão .amxx.'));
    if (file.fieldname === 'package' && !['.zip', '.rar'].includes(ext)) return cb(new Error('O pacote deve ser .zip ou .rar.'));
    cb(null, true);
  }
}).fields([
  { name: 'sma', maxCount: 1 },
  { name: 'amxx', maxCount: 1 },
  { name: 'package', maxCount: 1 },
  { name: 'extras', maxCount: 10 }
]);

function requireAuth(req, res, next) {
  if (req.session.isAdmin) return next();
  res.redirect('/admin/login');
}

// Renomeia os temporários do multer (que são salvos com UUID) para o nome ORIGINAL
// do upload. Assim o arquivo entregue ao cliente mantém o nome certo
// (ex.: mutar_microfone.amxx em vez de d192c539-...-amxx).
function keepOriginalNames(files) {
  const renameds = [];
  for (const f of (files || [])) {
    const baseRaw = (f.originalname || f.filename || 'arquivo')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '');
    const base = baseRaw || 'arquivo';
    const dir = path.dirname(f.path);
    let final = path.join(dir, base);
    let n = 1;
    const ext = path.extname(base);
    while (fs.existsSync(final) && final !== f.path) {
      final = path.join(dir, `${path.basename(base, ext)}_${n}${ext}`);
      n++;
    }
    try {
      fs.renameSync(f.path, final);
      renameds.push(final);
    } catch (e) {
      renameds.push(f.path);
    }
  }
  return renameds;
}

// ===== Login =====
router.get('/login', (req, res) => {
  if (req.session.isAdmin) return res.redirect('/admin');
  res.render('admin_login', { error: null });
});

router.post('/login', (req, res) => {
  const { password } = req.body;
  if (password === ADMIN_PASSWORD) {
    req.session.isAdmin = true;
    return res.redirect('/admin');
  }
  res.render('admin_login', { error: 'Senha incorreta.' });
});

router.post('/logout', (req, res) => {
  req.session.isAdmin = false;
  res.redirect('/admin/login');
});

// ===== Painel =====
router.get('/', requireAuth, async (req, res) => {
  res.render('admin', await adminData());
});

// ===== Helper com os dados do painel =====
async function adminData(extra) {
  return Object.assign({
    plugins: await store.getPlugins(),
    orders: (await store.getOrders()).slice().reverse(),
    suggestions: await store.getSuggestions().then(list => list.slice().reverse()),
    now: Date.now(),
    TTL: 24 * 60 * 60 * 1000
  }, extra || {});
}

// ===== Plugins: criar =====
router.post('/plugins', requireAuth, (req, res) => {
  upload(req, res, async (err) => {
    if (err) {
      return res.render('admin', await adminData({ error: err.message }));
    }
    const { name, description, price, customTag } = req.body;
    const usesCustomTag = customTag === 'on';
    if (!name || !price) {
      return res.render('admin', await adminData({ error: 'Nome e preço são obrigatórios.' }));
    }
    const files = req.files || {};
    const smaFile = (files['sma'] && keepOriginalNames(files['sma'])[0]) || null;
    const amxxFile = (files['amxx'] && keepOriginalNames(files['amxx'])[0]) || null;
    const extrasPaths = keepOriginalNames(files['extras'] || []);
    const packageFile = (files['package'] && keepOriginalNames(files['package'])[0]) || null;

    // Package (.zip/.rar) pode trazer sma/amxx/extras. Campo "sma" também aceita zip/rar por conveniência.
    let smaPath = smaFile && path.extname(smaFile).toLowerCase() === '.sma' ? smaFile : null;
    let amxxPath = amxxFile || null;
    let extraFiles = extrasPaths.slice();
    const packageCandidates = [];
    if (packageFile) packageCandidates.push(packageFile);
    if (smaFile && ['.zip', '.rar'].includes(path.extname(smaFile).toLowerCase())) packageCandidates.push(smaFile);

    try {
      for (const pkg of packageCandidates) {
        const extracted = await extractPluginPackage(pkg);
        if (!smaPath && extracted.sma) smaPath = extracted.sma;
        if (!amxxPath && extracted.amxx) amxxPath = extracted.amxx;
        if (extracted.extraFiles && extracted.extraFiles.length) {
          extraFiles = extraFiles.concat(extracted.extraFiles);
        }
      }
      // dedupe extras
      extraFiles = Array.from(new Set(extraFiles.map(f => path.resolve(f))));

      if (!smaPath && !amxxPath) {
        return res.render('admin', await adminData({ error: 'Envie um .sma, um .amxx pronto ou um pacote .zip/.rar contendo o plugin.' }));
      }

      await store.addPlugin({
        name,
        description,
        details: (req.body.details || '').trim(),
        price,
        customTag: usesCustomTag,
        downloadName: (req.body.downloadName || '').trim(),
        sourceFile: smaPath,
        amxxFile: amxxPath,
        extraFiles
      });
    } catch (e) {
      console.error('[Admin] Falha ao salvar plugin:', e.message);
      return res.render('admin', await adminData({ error: 'Falha ao salvar o plugin: ' + e.message }));
    }
    res.redirect('/admin#plugins');
  });
});

// ===== Plugins: editar (nome/preço/descrição) =====
router.post('/plugins/:id/edit', requireAuth, async (req, res) => {
  const p = await store.getPluginById(req.params.id);
  if (!p) return res.redirect('/admin#plugins');
  const { name, description, details, price } = req.body;
  await store.updatePlugin(p.id, {
    name: name || p.name,
    description: description !== undefined ? description : p.description,
    details: details !== undefined ? details : p.details,
    price: price !== '' ? Number(price) : p.price
  });
  res.redirect('/admin#plugins');
});

// ===== Plugins: ativar/desativar =====
router.post('/plugins/:id/toggle', requireAuth, async (req, res) => {
  const p = await store.getPluginById(req.params.id);
  if (p) await store.updatePlugin(p.id, { active: !p.active });
  res.redirect('/admin#plugins');
});

// ===== Plugins: excluir =====
router.post('/plugins/:id/delete', requireAuth, async (req, res) => {
  const p = await store.getPluginById(req.params.id);
  if (p) {
    for (const f of [p.sourceFile, p.amxxFile]) {
      try { if (f && fs.existsSync(f)) fs.unlinkSync(f); } catch (e) {}
    }
  }
  await store.deletePlugin(req.params.id);
  res.redirect('/admin#plugins');
});

// ===== Pedidos: aprovar manualmente =====
router.post('/orders/:id/approve', requireAuth, async (req, res) => {
  const order = await store.getOrderById(req.params.id);
  if (!order) return res.redirect('/admin#orders');
  if (order.status === 'pending') {
    const fakePayment = {
      id: 'manual-' + Date.now(),
      external_reference: order.id,
      status: 'approved'
    };
    const { processApprovedPayment } = require('../services/delivery');
    await processApprovedPayment(fakePayment);
  }
  res.redirect('/admin#orders');
});

// ===== Pedidos: upload do .amxx (compilação manual) =====
const uploadAmxx = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = path.join(store.DATA_DIR, 'deliver', req.params.id);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      cb(null, file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_'));
    }
  }),
  fileFilter: (req, file, cb) => {
    if (!file.originalname.toLowerCase().endsWith('.amxx')) {
      return cb(new Error('Apenas arquivos .amxx são permitidos.'));
    }
    cb(null, true);
  }
}).single('amxx');

router.post('/orders/:id/upload', requireAuth, (req, res) => {
  uploadAmxx(req, res, async (err) => {
    const order = await store.getOrderById(req.params.id);
    if (err || !order) {
      console.error('[Admin] Upload .amxx falhou:', err && err.message);
      return res.redirect('/admin#orders');
    }
    if (req.file) {
      const fileName = path.basename(req.file.path);
      await updateOrDeliver(order, `/download/${order.id}/${fileName}`, req.file.path);
      console.log(`[Admin] .amxx enviado manualmente para o pedido ${order.id}`);
    }
    res.redirect('/admin#orders');
  });
});

async function updateOrDeliver(order, downloadUrl, uploadedPath) {
  let deliveryData = null;
  let deliveryName = null;
  try {
    deliveryData = fs.readFileSync(uploadedPath);
    deliveryName = path.basename(uploadedPath);
  } catch (e) { /* ignora */ }
  await store.updateOrder(order.id, {
    status: 'delivered',
    deliveryType: 'amxx',
    downloadUrl,
    deliveryFile: uploadedPath || null,
    deliveryData,
    deliveryName,
    notice: 'Entregue via upload manual do .amxx pelo admin.',
    paymentStatus: order.paymentStatus || 'approved'
  });
}

// ===== Pedidos: visualizar =====
router.get('/orders/:id', requireAuth, async (req, res) => {
  const order = await store.getOrderById(req.params.id);
  if (!order) return res.status(404).render('404');
  res.render('admin_order', { order });
});

// ===== Pedidos: excluir (remove pedido + arquivos de entrega) =====
router.post('/orders/:id/delete', requireAuth, async (req, res) => {
  const order = await store.getOrderById(req.params.id);
  if (order) {
    for (const p of [order.deliveryFile, order.adminSmaFile, order.pendingSma]) {
      try { if (p && fs.existsSync(p) && !fs.statSync(p).isDirectory()) fs.unlinkSync(p); } catch (e) {}
    }
    try {
      const dir = path.join(store.DATA_DIR, 'deliver', order.id);
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {}
    await store.deleteOrder(order.id)
      .then(() => console.log(`[Admin] Pedido ${order.id} excluído.`))
      .catch(e => console.error('[Admin] Falha ao excluir pedido:', e.message));
  }
  res.redirect('/admin#orders');
});

// ===== Pedidos: baixar o .sma personalizado (conferir a tag) =====
router.get('/orders/:id/sma', requireAuth, async (req, res) => {
  const order = await store.getOrderById(req.params.id);
  if (!order) return res.status(404).render('404');
  const smaPath = order.adminSmaFile || order.pendingSma;
  if (smaPath && fs.existsSync(smaPath)) {
    const base = (order.pluginName || 'plugin').replace(/[^a-zA-Z0-9_-]/g, '_');
    return res.download(smaPath, `${base}_${order.id.slice(0, 8)}.sma`);
  }
  // Fallback: .sma guardado no banco (bytes) — sobrevive a restart/deploy
  if (order.adminSmaData && order.adminSmaData.length) {
    const base = (order.pluginName || 'plugin').replace(/[^a-zA-Z0-9_-]/g, '_');
    res.setHeader('Content-Type', 'text/plain');
    res.setHeader('Content-Disposition', `attachment; filename="${base}_${order.id.slice(0, 8)}.sma"`);
    return res.send(Buffer.from(order.adminSmaData));
  }
  return res.status(404).render('404');
});

// ===== Sugestões: marcar como lida =====
router.post('/suggestions/:id/read', requireAuth, async (req, res) => {
  await store.markSuggestionRead(req.params.id);
  res.redirect('/admin#sugestoes');
});

// ===== Sugestões: excluir =====
router.post('/suggestions/:id/delete', requireAuth, async (req, res) => {
  await store.deleteSuggestion(req.params.id);
  res.redirect('/admin#sugestoes');
});

module.exports = router;