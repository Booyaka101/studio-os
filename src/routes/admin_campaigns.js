import { Router } from 'express';
import { requireAdmin } from '../services/auth.js';
import { getSetting, setSetting, audit } from '../db/index.js';
import { parseTags } from '../services/growth.js';
import {
  CAMPAIGN_CHANNELS,
  CampaignError,
  resolveSegmentRecipients,
  filterReachableRecipients,
  createAndSendCampaign,
  runLifecycleAutomations,
} from '../services/campaigns.js';

export default function adminCampaignsRoutes(services) {
  const { db, mailer, sms } = services;
  const r = Router();
  r.use(requireAdmin);

  const who = (req) => (req.session.userId
    ? (db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId) || {}).email || 'staff'
    : 'staff');

  r.get('/', (req, res) => {
    const campaigns = db.prepare(
      'SELECT * FROM campaigns ORDER BY created_at DESC, id DESC LIMIT 50'
    ).all();

    const recentRuns = db.prepare(
      `SELECT ar.*, c.name AS client_name, c.email AS client_email
       FROM automation_runs ar
       JOIN clients c ON c.id = ar.client_id
       ORDER BY ar.sent_at DESC, ar.id DESC
       LIMIT 20`
    ).all();

    const tagSet = new Map();
    for (const row of db.prepare("SELECT tags FROM clients WHERE tags != ''").all()) {
      for (const t of parseTags(row.tags)) {
        const key = t.toLowerCase();
        if (!tagSet.has(key)) tagSet.set(key, t);
      }
    }
    const allTags = [...tagSet.values()].sort((a, b) => a.localeCompare(b));

    const automations = {
      auto_welcome_enabled: getSetting(db, 'auto_welcome_enabled', '1'),
      auto_winback_enabled: getSetting(db, 'auto_winback_enabled', '1'),
      auto_winback_days: getSetting(db, 'auto_winback_days', '21'),
      auto_winback_promo: getSetting(db, 'auto_winback_promo', ''),
      auto_milestone_enabled: getSetting(db, 'auto_milestone_enabled', '1'),
    };

    const initialCount = filterReachableRecipients(
      resolveSegmentRecipients(db, 'all', '', { now: services.now }),
      'email',
    ).length;

    res.render('admin/campaigns', {
      title: 'Campaigns',
      campaigns,
      recentRuns,
      allTags,
      automations,
      initialCount,
    });
  });

  r.get('/preview-count', (req, res) => {
    const segment = String(req.query.segment || 'all').trim();
    const segmentValue = String(req.query.segment_value ?? req.query.segmentValue ?? '').trim();
    const channel = String(req.query.channel || '').trim();

    const recipients = resolveSegmentRecipients(db, segment, segmentValue, { now: services.now });
    const count = CAMPAIGN_CHANNELS.includes(channel)
      ? filterReachableRecipients(recipients, channel).length
      : recipients.length;
    res.json({ count });
  });

  r.post('/send', async (req, res, next) => {
    const {
      subject,
      body_markdown,
      sms_text,
      channel,
      segment,
      segment_value,
      promo_code,
    } = req.body;
    try {
      const result = await createAndSendCampaign(db, {
        mailer,
        sms,
        baseUrl: services.baseUrl(req),
        subject,
        bodyMarkdown: body_markdown,
        smsText: sms_text,
        channel,
        segment,
        segmentValue: segment_value,
        promoCode: promo_code,
        staffEmail: who(req),
        now: services.now,
      });
      req.session.flash = `Campaign "${result.campaign.subject}" sent to ${result.sentCount} of ${result.recipientCount} recipient(s).`;
    } catch (err) {
      if (!(err instanceof CampaignError)) return next(err);
      req.session.flash = err.message;
    }
    return res.redirect('/admin/campaigns');
  });

  r.post('/automations', (req, res) => {
    const welcomeEnabled = req.body.auto_welcome_enabled ? '1' : '0';
    const winbackEnabled = req.body.auto_winback_enabled ? '1' : '0';
    const milestoneEnabled = req.body.auto_milestone_enabled ? '1' : '0';

    const rawDays = Number(req.body.auto_winback_days);
    if (!Number.isFinite(rawDays) || Math.floor(rawDays) < 1 || Math.floor(rawDays) > 365) {
      req.session.flash = 'Win-back inactivity days must be between 1 and 365.';
      return res.redirect('/admin/campaigns');
    }
    const winbackDays = String(Math.floor(rawDays));
    const winbackPromo = String(req.body.auto_winback_promo || '').trim().toUpperCase();

    setSetting(db, 'auto_welcome_enabled', welcomeEnabled);
    setSetting(db, 'auto_winback_enabled', winbackEnabled);
    setSetting(db, 'auto_winback_days', winbackDays);
    setSetting(db, 'auto_winback_promo', winbackPromo);
    setSetting(db, 'auto_milestone_enabled', milestoneEnabled);

    audit(
      db,
      who(req),
      'campaign_automations_update',
      `welcome:${welcomeEnabled} winback:${winbackEnabled}(${winbackDays}d) milestone:${milestoneEnabled}`,
    );
    req.session.flash = 'Lifecycle automation settings saved.';
    return res.redirect('/admin/campaigns');
  });

  r.post('/run-automations', async (req, res, next) => {
    try {
      const result = await runLifecycleAutomations(db, {
        mailer,
        sms,
        baseUrl: services.baseUrl(req),
        now: services.now,
      });
      audit(
        db,
        who(req),
        'campaign_automations_run',
        `welcome:${result.welcome} winback:${result.winback} milestone:${result.milestone}`,
      );
      req.session.flash = `Lifecycle automations ran: ${result.welcome} welcome, ${result.winback} winback, ${result.milestone} milestone sent.`;
    } catch (err) {
      return next(err);
    }
    return res.redirect('/admin/campaigns');
  });

  return r;
}
