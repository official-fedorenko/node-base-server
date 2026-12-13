// Admin: themes. One theme for the site and one for the admin (see core/themes.js); the choice applies at once.
export function registerThemes(app, { render, back, opts }) {
  const { router, themes } = app;
  const AREAS = ['site', 'admin'];

  router.get('/admin/themes', async (req, res) => {
    const areas = [];
    for (const area of AREAS) {
      const active = await themes.pick(area);
      areas.push({
        area,
        label: app.t(req.lang, `admin.themes.${area}`),
        options: themes.list().filter((t) => t.kinds.includes(area)).map((t) => ({ area, name: t.name, title: t.title, version: t.version, current: t.name === active?.name })),
      });
    }
    return render(req, res, 'admin/themes', { areas });
  }, opts);

  router.post('/admin/themes/use', async (req, res) => {
    const area = typeof req.body?.area === 'string' ? req.body.area : '';
    const name = typeof req.body?.name === 'string' ? req.body.name : '';
    try {
      await themes.select(area, name);
    } catch {
      return back(res, '/admin/themes', 'theme_bad');
    }
    await app.audit({ userId: req.user.id, action: 'admin.theme.use', target: `${area}:${name}`, req });
    return back(res, '/admin/themes', 'theme_set');
  }, opts);
}
