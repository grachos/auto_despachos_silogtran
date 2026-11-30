// TEMPORARY (branch only, never merge): waits `s` seconds (max 120) and answers, to prove the function may run longer than 60 s.
export default async function handler(req, res) {
  res.setHeader('cache-control', 'no-store');
  const s = Math.min(120, Math.max(0, Number(req.query?.s) || 0));
  const t0 = Date.now();
  await new Promise((r) => setTimeout(r, s * 1000));
  res.status(200).json({ ok: true, waitedSeconds: Math.round((Date.now() - t0) / 1000) });
}
