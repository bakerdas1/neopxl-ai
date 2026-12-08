import nodemailer from 'nodemailer';
import axios from 'axios';

// Email notification engine. Three providers:
//   - smtp  : plain SMTP (host/port/user/pass)
//   - gmail : Gmail SMTP with an app password
//   - azure : Microsoft Graph via OAuth2 client-credentials
//
// The connector config shape (stored in app_settings):
//   { provider, to,
//     smtp:  { host, port, user, pass, from, secure },
//     gmail: { user, appPassword },
//     azure: { clientId, clientSecret, tenantId, emailId } }

function smtpTransport(conn) {
  if (conn.provider === 'gmail') {
    const { user, appPassword } = conn.gmail || {};
    if (!user || !appPassword) throw new Error('Gmail user and app password are required');
    return nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 587,
      secure: false,
      auth: { user, pass: appPassword },
    });
  }
  const s = conn.smtp || {};
  if (!s.host) throw new Error('SMTP host is required');
  const auth = s.user ? { user: s.user, pass: s.pass } : undefined;
  return nodemailer.createTransport({
    host: s.host,
    port: s.port || 587,
    secure: !!s.secure,
    auth,
  });
}

function fromAddress(conn) {
  if (conn.provider === 'gmail') return conn.gmail?.user || conn.from;
  if (conn.provider === 'azure') return conn.azure?.emailId || conn.from;
  return conn.smtp?.from || conn.smtp?.user || conn.from;
}

async function azureAccessToken(conn) {
  const { clientId, clientSecret, tenantId } = conn.azure || {};
  if (!clientId || !clientSecret || !tenantId) {
    throw new Error('Azure Client ID, Client Secret and Tenant ID are required');
  }
  const res = await axios.post(
    `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`,
    new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
      scope: 'https://graph.microsoft.com/.default',
    }).toString(),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 20000 }
  );
  const token = res.data?.access_token;
  if (!token) throw new Error('Azure token request returned no access token');
  return token;
}

async function azureSend(conn, { to, subject, text }) {
  const token = await azureAccessToken(conn);
  const sender = conn.azure?.emailId || conn.from;
  await axios.post(
    `https://graph.microsoft.com/v1.0/users/${sender}/sendMail`,
    {
      message: {
        subject,
        body: { contentType: 'Text', content: text },
        toRecipients: [{ emailAddress: { address: to } }],
      },
      saveToSentItems: false,
    },
    { headers: { Authorization: `Bearer ${token}` }, timeout: 20000 }
  );
}

export async function sendNotificationEmail(connector, { subject, text }) {
  if (!connector || !connector.to) throw new Error('No recipient configured');
  const from = fromAddress(connector);
  if (connector.provider === 'azure') {
    await azureSend(connector, { to: connector.to, subject, text });
    return;
  }
  const transporter = smtpTransport(connector);
  await transporter.sendMail({ from, to: connector.to, subject, text });
}

export async function testEmailConnector(connector) {
  await sendNotificationEmail(connector, {
    subject: 'Neopxl AI — Test email',
    text: 'This is a test notification from Neopxl AI. If you received this, the email connector is configured correctly.',
  });
  return { ok: true };
}
