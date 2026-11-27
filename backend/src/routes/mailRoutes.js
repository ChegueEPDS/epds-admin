const express = require('express');
const controller = require('../controllers/mailController');
const { requireAuth, requireTenantFeature } = require('../middlewares/authMiddleware');

const router = express.Router();

router.get('/mailbox/accounts', requireAuth, requireTenantFeature('mail'), controller.listAccounts);
router.post('/mail/send', requireAuth, requireTenantFeature('mail', 'edit'), controller.resolveAccount, controller.sendMail);
router.get('/mailbox', requireAuth, requireTenantFeature('mail'), controller.resolveAccount, controller.listMailboxMessages);
router.get('/mailbox/:id', requireAuth, requireTenantFeature('mail'), controller.resolveAccount, controller.getMailboxMessage);
router.post('/mailbox/:id/forward', requireAuth, requireTenantFeature('mail', 'edit'), controller.resolveAccount, controller.forwardMailboxMessage);

module.exports = router;
