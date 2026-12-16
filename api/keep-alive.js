// Ping diario a Supabase para que el proyecto Free no se pause por inactividad.
// Vercel Cron lo ejecuta todos los días a las 11:00 UTC (8:00 en Córdoba), configurado en vercel.json.
// Hace 3 consultas livianas (solo lectura) a tablas distintas para que Supabase registre actividad real.
// Para probarlo a mano: abrí https://spineflow.org/api/keep-alive en el navegador.

export default async function handler(req, res) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !key) {
    return res.status(500).json({ ok: false, error: 'Faltan SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY en Vercel' });
  }

  const tables = ['profiles', 'subscriptions', 'exercise_progress'];
  const results = {};

  for (const table of tables) {
    try {
      const r = await fetch(`${url}/rest/v1/${table}?select=*&limit=1`, {
        headers: { apikey: key, Authorization: `Bearer ${key}` }
      });
      results[table] = r.status;
    } catch (err) {
      results[table] = `error: ${String(err.message)}`;
    }
  }

  const allOk = Object.values(results).every((s) => s === 200);
  if (!allOk) console.error('keep-alive con problemas', results);

  return res.status(allOk ? 200 : 502).json({
    ok: allOk,
    results,
    ts: new Date().toISOString()
  });
}
