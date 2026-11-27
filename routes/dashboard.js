import { Router } from 'express';
import { requireAuth } from '../middleware/requireAuth.js';

export default function dashboardRouter({ dbGetAllSitesSummary, dbGetSiteErrors, dbGetSite, dbClearSiteErrors, csrf }) {
  const router = Router();

  router.get('/', requireAuth, csrf, async (req, res) => {
    const sites = dbGetAllSitesSummary();
    res.render('dashboard', { sites, csrfToken: req.csrfToken() });
  });

  router.get('/site/:hostname', requireAuth, csrf, (req, res) => {
    const { hostname } = req.params;
    const site = dbGetSite(hostname);
    if (!site) return res.status(404).type('text/plain').send('Not found');
    const errors = dbGetSiteErrors(hostname);
    const cleared = req.query.cleared === undefined ? null : parseInt(req.query.cleared, 10) || 0;
    res.render('site', { site, errors, csrfToken: req.csrfToken(), cleared });
  });

  router.post('/site/:hostname/clear', requireAuth, csrf, (req, res) => {
    const { hostname } = req.params;
    if (!dbGetSite(hostname)) return res.status(404).type('text/plain').send('Not found');
    const count = dbClearSiteErrors(hostname);
    res.redirect(`/site/${encodeURIComponent(hostname)}?cleared=${count}`);
  });

  return router;
}
