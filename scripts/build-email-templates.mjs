// Builds the six Supabase Auth email templates (Authentication → Emails → Templates) in the Hisho brand.
// Output: docs/email-templates/<name>.html (paste into the Body "Source" tab) and SUBJECTS.md.
// Run: node scripts/build-email-templates.mjs
// Supabase variables used: {{ .ConfirmationURL }}, {{ .Token }}, {{ .Email }}, {{ .NewEmail }}.
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'docs/email-templates';
const LOGO = 'https://hisho.in/icons/icon-192.png';
const BRAND = '#C2410C';
const INK = '#1C1917';
const MUTED = '#57534E';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const button = (label) => `
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px">
            <tr>
              <td bgcolor="${BRAND}" style="border-radius:10px">
                <a href="{{ .ConfirmationURL }}" target="_blank"
                   style="display:inline-block;padding:14px 28px;font-family:${FONT};font-size:16px;font-weight:700;color:#FFFFFF;text-decoration:none;border-radius:10px">${label}</a>
              </td>
            </tr>
          </table>`;

const fallbackLink = `
          <p style="margin:0 0 24px;font-family:${FONT};font-size:13px;line-height:20px;color:${MUTED}">
            Button not working? Copy this link into your browser:<br>
            <a href="{{ .ConfirmationURL }}" style="color:${BRAND};word-break:break-all">{{ .ConfirmationURL }}</a>
          </p>`;

const code = (lead) => `
          <p style="margin:0 0 8px;font-family:${FONT};font-size:15px;line-height:24px;color:${INK}">${lead}</p>
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px">
            <tr>
              <td style="background:#FFF7ED;border:1px solid #FED7AA;border-radius:10px;padding:14px 24px;font-family:'SFMono-Regular',Consolas,'Courier New',monospace;font-size:28px;font-weight:700;letter-spacing:6px;color:${INK}">{{ .Token }}</td>
            </tr>
          </table>`;

const p = (text) => `
          <p style="margin:0 0 16px;font-family:${FONT};font-size:15px;line-height:24px;color:${INK}">${text}</p>`;

const note = (text) => `
          <p style="margin:0;padding-top:16px;border-top:1px solid #E7E5E4;font-family:${FONT};font-size:13px;line-height:20px;color:${MUTED}">${text}</p>`;

function layout({ preheader, title, body }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>${title}</title>
</head>
<body style="margin:0;padding:0;background:#F5F5F4">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0">${preheader}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#F5F5F4">
    <tr>
      <td align="center" style="padding:32px 16px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px">
          <tr>
            <td style="padding:0 4px 20px">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="vertical-align:middle"><img src="${LOGO}" width="40" height="40" alt="Hisho" style="display:block;border:0;border-radius:10px"></td>
                  <td style="vertical-align:middle;padding-left:10px;font-family:${FONT};font-size:24px;font-weight:800;letter-spacing:-0.5px;color:${INK}">hisho</td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="background:#FFFFFF;border-radius:16px;border-top:4px solid #EA580C;padding:32px 32px 28px">
          <h1 style="margin:0 0 16px;font-family:${FONT};font-size:22px;line-height:30px;font-weight:700;color:${INK}">${title}</h1>${body}
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:20px 16px 0;font-family:${FONT};font-size:12px;line-height:18px;color:#78716C">
              <strong style="color:${MUTED}">Hisho</strong> &middot; your society's secretary<br>
              Need help? Write to <a href="mailto:support@hisho.in" style="color:${BRAND};text-decoration:none">support@hisho.in</a><br>
              <a href="https://hisho.in" style="color:#78716C;text-decoration:none">hisho.in</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`;
}

const IGNORE = "If you didn't ask for this, you can ignore this email. Nothing will change.";

const templates = [
  {
    file: 'confirm-sign-up',
    label: 'Confirm sign up',
    subject: 'Confirm your email for Hisho',
    title: 'Confirm your email',
    preheader: 'One click to finish setting up your Hisho account.',
    body: p('Welcome to Hisho! Confirm this email address to finish creating your account.') +
      button('Confirm email') + fallbackLink +
      note("If you didn't create a Hisho account, you can ignore this email."),
  },
  {
    file: 'invite-user',
    label: 'Invite user',
    subject: "You're invited to Hisho",
    title: "You're invited to Hisho",
    preheader: 'Your housing society has invited you to Hisho.',
    body: p('You have been invited to join your housing society on Hisho. See your bills, pay dues, read notices and raise complaints, all in one place.') +
      button('Accept invite') + fallbackLink +
      note("If you weren't expecting this invite, you can ignore this email."),
  },
  {
    file: 'magic-link-or-otp',
    label: 'Magic link or OTP',
    subject: 'Your Hisho sign-in link',
    title: 'Sign in to Hisho',
    preheader: 'Your one-time sign-in link and code.',
    body: p('Tap the button to sign in. The link works only once.') +
      button('Sign in') + code('Or enter this code in the app:') +
      note(IGNORE),
  },
  {
    file: 'change-email-address',
    label: 'Change email address',
    subject: 'Confirm your new email for Hisho',
    title: 'Confirm your new email',
    preheader: 'Confirm the change of your Hisho email address.',
    body: p('You asked to change the email on your Hisho account from <strong>{{ .Email }}</strong> to <strong>{{ .NewEmail }}</strong>.') +
      button('Confirm new email') + fallbackLink +
      note("If you didn't ask for this change, ignore this email and your email stays the same. Write to support@hisho.in if you think someone else is using your account."),
  },
  {
    file: 'reset-password',
    label: 'Reset password',
    subject: 'Reset your Hisho password',
    title: 'Reset your password',
    preheader: 'Set a new password for your Hisho account.',
    body: p('We got a request to reset the password for <strong>{{ .Email }}</strong>. Tap the button to choose a new one. The link works only once.') +
      button('Set new password') + fallbackLink +
      note("If you didn't ask to reset your password, ignore this email. Your password stays the same."),
  },
  {
    file: 'reauthentication',
    label: 'Reauthentication',
    subject: 'Your Hisho verification code',
    title: 'Confirm it’s you',
    preheader: 'Your Hisho verification code.',
    body: code('Enter this code in Hisho to continue:') +
      note("If you didn't try to make a change in Hisho, ignore this email and write to support@hisho.in."),
  },
];

mkdirSync(OUT, { recursive: true });
let subjects = '# Hisho email templates (Supabase → Authentication → Emails → Templates)\n\n' +
  'For each template: paste the Subject below, then open Body → Source, select all, paste the .html file, Save.\n\n' +
  '| Template | Subject | Body file |\n|---|---|---|\n';
for (const t of templates) {
  writeFileSync(`${OUT}/${t.file}.html`, layout(t));
  subjects += `| ${t.label} | ${t.subject} | ${t.file}.html |\n`;
}
writeFileSync(`${OUT}/SUBJECTS.md`, subjects);
console.log(`wrote ${templates.length} templates to ${OUT}`);
