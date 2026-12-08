// 截图取字：可选模块，首次使用时才去拿识别引擎和语言包（约 15MB）
let workerP = null;

async function getWorker(onProgress) {
  if (workerP) return workerP;
  workerP = (async () => {
    const mod = await import('https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.esm.min.js');
    const Tesseract = mod.default || mod;
    const worker = await Tesseract.createWorker(['chi_sim', 'eng'], 1, {
      logger: m => {
        if (onProgress && m.status) {
          const pct = m.progress ? Math.round(m.progress * 100) : null;
          onProgress(m.status, pct);
        }
      }
    });
    await worker.setParameters({ preserve_interword_spaces: '1' });
    return worker;
  })().catch(e => { workerP = null; throw e; });
  return workerP;
}

export async function ocrImage(file, onProgress) {
  const w = await getWorker(onProgress);
  const { data } = await w.recognize(file);
  return (data.text || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
