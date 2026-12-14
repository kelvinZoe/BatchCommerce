require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const { createClient } = require('@supabase/supabase-js');
const { randomBytes } = require('node:crypto');

// Note: Using native Node.js fetch (available in Node 18+)
// No need to import fetch - it's global

const app = express();

function getAllowedOrigins() {
  return String(process.env.ADMIN_API_ALLOWED_ORIGINS || process.env.APP_BASE_URL || '')
    .split(',')
    .map(origin => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function isLocalOrigin(origin) {
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(String(origin || '').trim());
}

function isAllowedCorsOrigin(origin) {
  const normalized = String(origin || '').trim().replace(/\/+$/, '');
  if (!normalized) return true;
  if (process.env.NODE_ENV !== 'production' && isLocalOrigin(normalized)) return true;
  return getAllowedOrigins().includes(normalized);
}

app.use((req, res, next) => {
  const origin = String(req.headers.origin || '').trim().replace(/\/+$/, '');
  if (origin && isAllowedCorsOrigin(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
  }
  res.header('Vary', 'Origin');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  
  if (req.method === 'OPTIONS') {
    return isAllowedCorsOrigin(origin) ? res.sendStatus(204) : res.sendStatus(403);
  }
  next();
});

app.use(bodyParser.json());

const {
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  RESEND_API_KEY,
  EMAIL_FROM,
  RESEND_FROM_EMAIL,
  EMAIL_LOGO_URL,
  APP_BASE_URL,
  AUTH_CALLBACK_URL,
  PORT = 3000
} = process.env;

const DEFAULT_PRODUCTION_APP_URL = 'https://batchcommerce.vercel.app';
const SYSTEM_EMAIL_FROM = 'BatchCommerce Support <support@pharma-uci.com>';

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing required environment variables. See .env.example');
  process.exit(1);
}

const supa = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false }
});

function getResendFromEmail() {
  return SYSTEM_EMAIL_FROM;
}

function getEmailLogoUrl() {
  const configured = String(EMAIL_LOGO_URL || '').trim();
  return configured || `${DEFAULT_PRODUCTION_APP_URL}/assets/BatchCommerce.png`;
}

function getAppBaseUrl() {
  const configured = String(APP_BASE_URL || '').trim().replace(/\/+$/, '');
  const isLocalhost = /^(https?:\/\/)?(localhost|127\.0\.0\.1)(:\d+)?$/i.test(configured);

  if (configured && !(process.env.NODE_ENV === 'production' && isLocalhost)) {
    return configured;
  }

  if (process.env.NODE_ENV === 'production') {
    return DEFAULT_PRODUCTION_APP_URL;
  }

  return configured;
}

function getAuthCallbackUrl() {
  const baseUrl = getAppBaseUrl();
  return baseUrl ? `${baseUrl}/auth/callback` : '';
}

function getRequestOrigin(req) {
  const rawOrigin = String(req?.headers?.origin || '').trim();
  const rawForwardedProto = String(req?.headers?.['x-forwarded-proto'] || '').trim();
  const rawForwardedHost = String(req?.headers?.['x-forwarded-host'] || '').trim();
  const rawHost = String(req?.headers?.host || '').trim();

  if (/^https?:\/\//i.test(rawOrigin)) {
    return rawOrigin.replace(/\/+$/, '');
  }

  if (rawForwardedProto && rawForwardedHost) {
    return `${rawForwardedProto}://${rawForwardedHost}`.replace(/\/+$/, '');
  }

  if (rawHost) {
    const protocol = rawForwardedProto || 'https';
    return `${protocol}://${rawHost}`.replace(/\/+$/, '');
  }

  return '';
}

function isLocalUrl(value) {
  return /^(https?:\/\/)?(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(String(value || '').trim());
}

function resolveCallbackBaseUrl(req) {
  // Explicit override always wins (both prod and dev)
  const explicitCallback = String(AUTH_CALLBACK_URL || '').trim();
  if (explicitCallback && /^https?:\/\//i.test(explicitCallback)) {
    return explicitCallback.replace(/\/auth\/callback\/?$/i, '').replace(/\/+$/, '');
  }

  // Use configured APP_BASE_URL (includes localhost in dev)
  const configuredBaseUrl = getAppBaseUrl();
  if (configuredBaseUrl) {
    return configuredBaseUrl;
  }

  // Derive from request origin
  const requestOrigin = getRequestOrigin(req);
  if (requestOrigin) {
    return requestOrigin;
  }

  if (process.env.NODE_ENV === 'production') {
    return DEFAULT_PRODUCTION_APP_URL;
  }

  return '';
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function normalizePhoneNumber(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) {
    return '';
  }

  const digits = trimmed.replace(/\D/g, '');
  if (!digits) {
    return '';
  }

  if (trimmed.startsWith('+')) {
    return `+${digits}`;
  }

  if (digits.startsWith('233') && digits.length === 12) {
    return `+${digits}`;
  }

  if (digits.startsWith('0') && digits.length === 10) {
    return `+233${digits.slice(1)}`;
  }

  return digits.length >= 10 ? `+${digits}` : digits;
}

function normalizeUsername(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .replace(/[-._]{2,}/g, '-');
}

function normalizeShopSlug(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

async function getSuggestedUsername(baseUsername, excludeUserId) {
  const normalizedBase = normalizeUsername(baseUsername) || 'user';
  const { data, error } = await supa.from('app_users')
    .select('id, username')
    .ilike('username', `${normalizedBase}%`);

  if (error || !Array.isArray(data) || data.length === 0) {
    return normalizedBase;
  }

  const taken = new Set(
    data
      .filter((row) => row?.id !== excludeUserId)
      .map((row) => String(row?.username || '').toLowerCase())
      .filter(Boolean)
  );

  if (!taken.has(normalizedBase)) {
    return normalizedBase;
  }

  let suffix = 1;
  while (taken.has(`${normalizedBase}-${suffix}`)) {
    suffix += 1;
  }

  return `${normalizedBase}-${suffix}`;
}

async function ensureAdminAccessForShop(req, shopId) {
  if (!shopId) {
    return { ok: false, status: 400, body: { error: 'shopId required' } };
  }

  const { data: membership, error: membershipError } = await supa
    .from('shop_memberships')
    .select('is_owner, roles(name)')
    .eq('shop_id', shopId)
    .eq('auth_user_id', req.authUserId)
    .eq('is_active', true)
    .maybeSingle();

  if (membershipError || !membership) {
    return { ok: false, status: 403, body: { error: 'forbidden' } };
  }

  const roleRow = Array.isArray(membership.roles) ? membership.roles[0] : membership.roles;
  const roleName = String(roleRow?.name || '').toLowerCase();
  const isAdmin = Boolean(membership.is_owner) || roleName === 'admin';
  if (!isAdmin) {
    return { ok: false, status: 403, body: { error: 'forbidden' } };
  }

  return { ok: true };
}

async function ensureAdminAccessForBatchProduct(req, batchProductId) {
  const { data: batchProduct, error } = await supa
    .from('batch_products')
    .select('id, shop_id, batch_id, product_id, preorder_price, stock_price')
    .eq('id', batchProductId)
    .maybeSingle();

  if (error || !batchProduct) {
    return { ok: false, status: 404, body: { error: 'batch_product not found' } };
  }

  const adminAccess = await ensureAdminAccessForShop(req, batchProduct.shop_id);
  if (!adminAccess.ok) {
    return adminAccess;
  }

  return { ok: true, batchProduct };
}

async function generateVerificationLink(email, req) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail) {
    return '';
  }

  const callbackBaseUrl = resolveCallbackBaseUrl(req);
  const redirectTo = callbackBaseUrl ? `${callbackBaseUrl}/auth/callback` : '';

  // Use 'signup' type so Supabase generates a proper email-confirmation link
  // (not an invite token, which has a very short TTL and a different flow)
  const { data, error } = await supa.auth.admin.generateLink({
    type: 'signup',
    email: normalizedEmail,
    options: redirectTo ? { redirectTo } : undefined
  });

  if (error) {
    throw new Error(error.message || 'Could not generate verification link.');
  }

  return data?.properties?.action_link || '';
}

async function generatePasswordResetLink(email, req) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail) {
    return '';
  }

  const callbackBaseUrl = resolveCallbackBaseUrl(req);
  const redirectTo = callbackBaseUrl ? `${callbackBaseUrl}/reset-password` : '';
  const { data, error } = await supa.auth.admin.generateLink({
    type: 'recovery',
    email: normalizedEmail,
    options: redirectTo ? { redirectTo } : undefined
  });

  if (error) {
    throw new Error(error.message || 'Could not generate password reset link.');
  }

  return data?.properties?.action_link || '';
}

async function sendEmailWithResend({ to, subject, text, html }) {
  if (!RESEND_API_KEY) {
    throw new Error('Resend is not configured.');
  }

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${RESEND_API_KEY}`
    },
    body: JSON.stringify({
      from: getResendFromEmail(),
      to: [to],
      subject,
      text,
      html
    })
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw new Error(`Resend request failed (${response.status}): ${errorText}`);
  }

  console.log(`Email sent via Resend from ${getResendFromEmail()} to ${to}`);
  return true;
}

function buildEmailHtml({ safeName, safeLink, fallbackUrl, hasLink }) {
  const safeLogoUrl = escapeHtml(getEmailLogoUrl());
  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; line-height: 1.6; color: #0f172a; background: #f8fafc; padding: 24px;">
      <div style="max-width: 560px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px;">
        <img src="${safeLogoUrl}" width="280" alt="BatchCommerce" style="display:block;width:280px;max-width:100%;height:auto;margin:0 0 22px;border:0;border-radius:10px;">
        <p style="margin: 0 0 8px; font-size: 13px; letter-spacing: 0.04em; text-transform: uppercase; color: #475569;">BatchCommerce</p>
        <h2 style="margin: 0 0 12px; font-size: 24px; line-height: 1.3; color: #0f172a;">Verify Your Email</h2>
        <p style="margin: 0 0 12px;">Hello ${safeName},</p>
        <p style="margin: 0 0 12px;">Your account was created successfully. Confirm your email address to activate your account.</p>
        ${hasLink ? `<p style="margin: 20px 0;"><a href="${safeLink}" style="display:inline-block;padding:12px 18px;background:#0f172a;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">Verify Email</a></p>` : ''}
        ${hasLink ? `<p style="margin: 0 0 12px; font-size: 13px; color: #475569;">If the button does not work, copy and paste this link in your browser:</p><p style="margin: 0 0 16px; word-break: break-all;"><a href="${safeLink}" style="color:#2563eb;">${safeLink}</a></p>` : ''}
        ${!hasLink && fallbackUrl ? `<p style="margin: 0 0 12px;">Open <a href="${fallbackUrl}" style="color:#2563eb;">${fallbackUrl}</a> and continue verification from the sign-in screen.</p>` : ''}
        <p style="margin: 0; color: #475569;">If you did not request this account, you can ignore this email.</p>
      </div>
    </div>
  `;
}

async function sendVerificationEmail({ email, fullName, verificationLink }) {
  const safeName = escapeHtml(fullName || 'there');
  const safeLink = escapeHtml(verificationLink || '');
  const fallbackUrl = escapeHtml(getAppBaseUrl() || '');
  const hasLink = Boolean(safeLink);
  const plainFallbackUrl = getAppBaseUrl() || '';
  const subject = 'Verify your BatchCommerce account';
  const textBody = [
    `Hello ${fullName || 'there'},`,
    '',
    'Your BatchCommerce account was created successfully.',
    'Please verify your email address to activate your account.',
    hasLink ? `Verify now: ${verificationLink}` : '',
    !hasLink && plainFallbackUrl ? `Open this app and continue verification: ${plainFallbackUrl}` : '',
    '',
    'If you did not request this, you can ignore this email.'
  ].filter(Boolean).join('\n');
  const html = buildEmailHtml({ safeName, safeLink, fallbackUrl, hasLink });

  return sendEmailWithResend({
    to: email,
    subject,
    text: textBody,
    html
  });
}

async function sendPasswordResetEmail({ email, passwordResetLink }) {
  const safeLink = escapeHtml(passwordResetLink);
  const safeLogoUrl = escapeHtml(getEmailLogoUrl());
  const subject = 'Reset your BatchCommerce password';
  const text = [
    'We received a request to reset your BatchCommerce password.',
    '',
    `Reset your password: ${passwordResetLink}`,
    '',
    'If you did not request this, you can safely ignore this email.'
  ].join('\n');
  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; line-height: 1.6; color: #102d2a; background: #fbf8ef; padding: 24px;">
      <div style="max-width: 560px; margin: 0 auto; background: #ffffff; border: 1px solid #dce7e2; border-radius: 14px; padding: 28px;">
        <img src="${safeLogoUrl}" width="280" alt="BatchCommerce" style="display:block;width:280px;max-width:100%;height:auto;margin:0 0 22px;border:0;border-radius:10px;">
        <p style="margin: 0 0 8px; font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; color: #158f82;">BatchCommerce Support</p>
        <h2 style="margin: 0 0 14px; font-size: 25px; line-height: 1.3; color: #102d2a;">Reset your password</h2>
        <p style="margin: 0 0 14px;">We received a request to reset your BatchCommerce password.</p>
        <p style="margin: 22px 0;"><a href="${safeLink}" style="display:inline-block;padding:12px 18px;background:#102d2a;color:#ffffff;text-decoration:none;border-radius:9px;font-weight:600;">Reset password</a></p>
        <p style="margin: 0 0 10px; font-size: 13px; color: #47635f;">If the button does not work, copy and paste this link:</p>
        <p style="margin: 0 0 18px; word-break: break-all; font-size: 13px;"><a href="${safeLink}" style="color:#0b685f;">${safeLink}</a></p>
        <p style="margin: 0; color: #47635f;">If you did not request this, you can safely ignore this email.</p>
      </div>
    </div>
  `;

  return sendEmailWithResend({
    to: email,
    subject,
    text,
    html
  });
}

async function createAuthAndAppUser({
  email,
  password,
  full_name,
  phone = '',
  roleId,
  autoConfirm = true,
  username,
  createAppUser = true
}) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const normalizedPhone = normalizePhoneNumber(phone);
  const authPayload = {
    password,
    user_metadata: { full_name, phone: normalizedPhone, username: username || undefined }
  };

  if (normalizedEmail) {
    authPayload.email = normalizedEmail;
    authPayload.email_confirm = autoConfirm;
  }

  if (normalizedPhone) {
    authPayload.phone = normalizedPhone;
    authPayload.phone_confirm = autoConfirm;
  }

  const { data: authData, error: authError } = await supa.auth.admin.createUser(authPayload);

  if (authError) {
    console.error('❌ Supabase Auth API rejected request:');
    console.error('Error:', JSON.stringify(authError, null, 2));

    if (authError.code === 'email_exists' || authError.message?.toLowerCase().includes('email exists')) {
      return {
        ok: false,
        status: 409,
        body: {
          error: 'user_exists',
          detail: 'This email is already registered. Please sign in instead.'
        }
      };
    }

    if (authError.code === 'phone_exists' || authError.message?.toLowerCase().includes('phone')) {
      return {
        ok: false,
        status: 409,
        body: {
          error: 'user_exists',
          detail: 'This phone number is already registered. Please sign in instead.'
        }
      };
    }

    return { ok: false, status: 400, body: { error: 'supabase_auth_error', detail: authError } };
  }

  const authUser = authData?.user;
  const authId = authUser?.id;

  if (!authId) {
    return {
      ok: false,
      status: 400,
      body: {
        error: 'supabase_auth_error',
        detail: 'Auth user creation succeeded but returned no user ID.'
      }
    };
  }

  if (!createAppUser) {
    return { ok: true, body: { success: true, authUserId: authId } };
  }

  const uname = username || (normalizedEmail.includes('@') ? normalizedEmail.split('@')[0] : normalizedPhone || 'user');

  const { data: existingUser } = await supa.from('app_users')
    .select('id')
    .eq('username', uname)
    .single();

  if (existingUser) {
    return {
      ok: false,
      status: 409,
      body: {
        error: 'user_exists',
        detail: `User with username "${uname}" already exists`
      }
    };
  }

  const { data, error } = await supa.from('app_users').insert({
    auth_id: authId,
    username: uname,
    full_name,
    phone: normalizedPhone,
    email: normalizedEmail || null,
    is_active: true
  }).select('id').single();

  if (error) {
    console.error('❌ App users insert failed:', error);
    console.error('Attempted to insert: auth_id=', authId, 'username=', uname);

    try {
      const deleteRes = await fetch(`${SUPABASE_URL.replace(/\/\/$/, '')}/auth/v1/admin/users/${authId}`, {
        method: 'DELETE',
        headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` }
      });
      if (deleteRes.ok) {
        console.log('✅ Cleaned up auth user after app_users insert failure');
      }
    } catch (cleanupErr) {
      console.error('⚠️ Failed to cleanup auth user:', cleanupErr);
    }

    return { ok: false, status: 500, body: { error: 'db_insert_error', detail: error.message } };
  }

  return { ok: true, body: { success: true, appUserId: data.id, authUserId: authId } };
}

function isMissingMembershipColumnError(error) {
  const code = String(error?.code || '').toUpperCase();
  const msg = String(error?.message || '').toLowerCase();
  return (code === '42703' || code === 'PGRST204')
    && ['membership_status', 'invited_at', 'accepted_at', 'invited_by', 'column'].some((part) => msg.includes(part));
}

async function ensureShopMembership({ shopId, authUserId, appUserId, roleId, isActive = true, membershipStatus = 'active', invitedBy = null }) {
  const now = new Date().toISOString();
  const basePayload = {
    shop_id: shopId,
    auth_user_id: authUserId,
    app_user_id: appUserId,
    role_id: roleId || null,
    is_owner: false,
    is_active: membershipStatus === 'active' ? isActive : false
  };

  const payloads = [
    {
      ...basePayload,
      membership_status: membershipStatus,
      invited_at: now,
      accepted_at: membershipStatus === 'active' ? now : null,
      invited_by: invitedBy
    },
    {
      ...basePayload,
      membership_status: membershipStatus,
      invited_at: now,
      accepted_at: membershipStatus === 'active' ? now : null
    },
    {
      ...basePayload,
      membership_status: membershipStatus,
      accepted_at: membershipStatus === 'active' ? now : null
    },
    {
      ...basePayload,
      membership_status: membershipStatus
    },
    basePayload
  ];

  let lastError = null;
  for (const payload of payloads) {
    const { error } = await supa.from('shop_memberships').upsert(payload, {
      onConflict: 'shop_id,auth_user_id'
    });

    if (!error) {
      return { ok: true };
    }

    lastError = error;
    if (!isMissingMembershipColumnError(error)) {
      break;
    }
  }

  return {
    ok: false,
    error: lastError || new Error('Failed to assign the user to this shop')
  };
}

async function findExistingAppUser({ email, phone, username }) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const normalizedPhone = normalizePhoneNumber(phone || '');
  const normalizedUsername = String(username || '').trim();

  const attempts = [
    normalizedEmail
      ? () => supa.from('app_users').select('id, auth_id, email, phone, username').eq('email', normalizedEmail).limit(1).maybeSingle()
      : null,
    normalizedPhone
      ? () => supa.from('app_users').select('id, auth_id, email, phone, username').eq('phone', normalizedPhone).limit(1).maybeSingle()
      : null,
    normalizedUsername
      ? () => supa.from('app_users').select('id, auth_id, email, phone, username').eq('username', normalizedUsername).limit(1).maybeSingle()
      : null
  ].filter(Boolean);

  for (const run of attempts) {
    const { data, error } = await run();
    if (error) {
      continue;
    }
    if (data?.id && data?.auth_id) {
      return data;
    }
  }

  return null;
}

async function cleanupCreatedUser(authUserId) {
  if (!authUserId) return;

  try {
    await supa.from('app_users').delete().eq('auth_id', authUserId);
  } catch (error) {
    console.warn('⚠️ Failed to cleanup app_users row after membership failure:', error?.message || error);
  }

  try {
    await fetch(`${SUPABASE_URL.replace(/\/$/, '')}/auth/v1/admin/users/${authUserId}`, {
      method: 'DELETE',
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    });
  } catch (error) {
    console.warn('⚠️ Failed to cleanup auth user after membership failure:', error?.message || error);
  }
}

// Protect admin routes with a Supabase access token. Route handlers must still
// verify shop-level admin access before using the service-role client.
async function requireAdminAuth(req, res, next) {
  const auth = String(req.headers['authorization'] || '').trim();
  const parts = auth.split(' ');

  if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const token = parts[1];

  // Primary path: authenticate caller with a Supabase access token.
  const { data, error } = await supa.auth.getUser(token);
  if (error || !data?.user?.id) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (data.user.app_metadata?.must_change_password === true && req.path !== '/account/replace-temporary-password') {
    return res.status(403).json({ error: 'Change your temporary password first.' });
  }

  req.authUserId = data.user.id;
  req.authAccount = data.user;
  next();
}

app.post('/admin/reset-user-password', requireAdminAuth, async (req, res) => {
  try {
    const { shopId, userId } = req.body || {};
    if (typeof shopId !== 'string' || !/^[0-9a-f-]{36}$/i.test(shopId) ||
        !Number.isSafeInteger(userId) || userId < 1) {
      return res.status(400).json({ error: 'Select a valid shop and team member.' });
    }
    const { data: caller, error: callerError } = await supa.from('shop_memberships')
      .select('is_owner, app_user_id, roles(name, is_system, shop_id), shops!inner(is_active)')
      .eq('shop_id', shopId).eq('auth_user_id', req.authUserId)
      .eq('membership_status', 'active').eq('is_active', true).eq('shops.is_active', true).maybeSingle();
    const { data: actor, error: actorError } = await supa.from('app_users')
      .select('id').eq('auth_id', req.authUserId).eq('is_active', true).maybeSingle();
    const callerRole = caller?.roles;
    if (callerError || actorError || !caller || !actor || actor.id !== caller.app_user_id ||
        !(caller.is_owner || (callerRole?.shop_id === shopId && callerRole.is_system &&
          String(callerRole.name).toLowerCase() === 'admin'))) {
      return res.status(403).json({ error: 'Only an active shop owner or system admin can reset staff passwords.' });
    }

    const { data: target, error: targetError } = await supa.from('app_users')
      .select('auth_id').eq('id', userId).maybeSingle();
    if (targetError || !target?.auth_id || target.auth_id === req.authUserId) {
      return res.status(403).json({ error: 'This account is not eligible for a shop password reset.' });
    }
    const { data: memberships, error: membershipError } = await supa.from('shop_memberships')
      .select('shop_id, is_owner, app_user_id, roles(name, shop_id)').eq('auth_user_id', target.auth_id).limit(2);
    const member = memberships?.[0];
    if (membershipError || memberships?.length !== 1 || member.shop_id !== shopId ||
        member.app_user_id !== userId || member.is_owner || member.roles?.shop_id !== shopId ||
        String(member.roles.name).toLowerCase() === 'admin') {
      return res.status(403).json({ error: 'This action is only available for non-admin staff accounts linked to this shop alone.' });
    }
    const { data: platformAdmin, error: platformError } = await supa.rpc('is_platform_admin', { p_user_id: target.auth_id });
    if (platformError || platformAdmin) return res.status(403).json({ error: 'This account is not eligible for a shop password reset.' });

    const { error: auditError } = await supa.from('audit_log').insert({
      shop_id: shopId, actor_user_id: actor.id, action: 'password_reset_requested',
      entity_table: 'app_users', entity_id: userId, entity_uuid: target.auth_id
    });
    if (auditError) return res.status(500).json({ error: 'Could not record the reset request. No password was changed.' });

    const temporaryPassword = `Aa1!${randomBytes(18).toString('base64url')}`;
    const { error } = await supa.auth.admin.updateUserById(target.auth_id, {
      password: temporaryPassword, app_metadata: { must_change_password: true }
    });
    if (error) return res.status(502).json({ error: 'Auth could not reset the password.' });

    const { error: completionError } = await supa.from('audit_log').insert({
      shop_id: shopId, actor_user_id: actor.id, action: 'password_reset_completed',
      entity_table: 'app_users', entity_id: userId, entity_uuid: target.auth_id
    });
    if (completionError) console.error('Could not record password reset completion', { shopId, userId });
    res.set('Cache-Control', 'no-store');
    return res.json({ temporaryPassword });
  } catch {
    return res.status(500).json({ error: 'Could not complete the password reset.' });
  }
});

app.post('/account/replace-temporary-password', requireAdminAuth, async (req, res) => {
  try {
    const { password, temporaryPassword } = req.body || {};
    if (req.authAccount.app_metadata?.must_change_password !== true) {
      return res.status(403).json({ error: 'This account does not have a temporary password.' });
    }
    if (typeof password !== 'string' || password.trim().length < 12 || password.length > 72 ||
        /^Aa1![A-Za-z0-9_-]{24}$/.test(password)) {
      return res.status(400).json({ error: 'Choose a new password of 12 to 72 characters, not a temporary password.' });
    }
    if (typeof temporaryPassword !== 'string' || !/^Aa1![A-Za-z0-9_-]{24}$/.test(temporaryPassword)) {
      return res.status(400).json({ error: 'Enter the temporary password from your shop admin.' });
    }
    const isolatedAuth = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
    const account = req.authAccount;
    const identity = account.email ? { email: account.email } : { phone: account.phone };
    const { data: proof, error: proofError } = await isolatedAuth.auth.signInWithPassword({
      ...identity, password: temporaryPassword
    });
    if (proofError || proof?.user?.id !== req.authUserId || !proof.session?.access_token) {
      return res.status(400).json({ error: 'The temporary password is not valid.' });
    }
    const { error } = await supa.auth.admin.updateUserById(req.authUserId, {
      password, app_metadata: { must_change_password: false }
    });
    if (error) return res.status(400).json({ error: 'Could not set the new password. Check the password requirements and try again.' });
    const { error: signOutError } = await supa.auth.admin.signOut(proof.session.access_token, 'global');
    if (signOutError) console.warn('Could not revoke previous sessions after password replacement', { userId: req.authUserId });
    return res.json({ success: true });
  } catch {
    return res.status(500).json({ error: 'Could not set the new password.' });
  }
});

app.post('/admin/create-user', requireAdminAuth, async (req, res) => {
  try {
    const { email, password, full_name, phone = '', roleId, autoConfirm = true, username, shopId } = req.body;
    if ((!email && !phone) || !password || !full_name) {
      return res.status(400).json({ error: 'email_or_phone,password,full_name required' });
    }

    // When not using the shared admin secret, require caller to be active admin/owner in the target shop.
    const adminAccess = await ensureAdminAccessForShop(req, shopId);
    if (!adminAccess.ok) {
      return res.status(adminAccess.status).json(adminAccess.body);
    }

    let inviterAppUserId = null;
    if (req.authUserId) {
      const { data: inviter } = await supa.from('app_users').select('id').eq('auth_id', req.authUserId).maybeSingle();
      inviterAppUserId = inviter?.id || null;
    }

    const result = await createAuthAndAppUser({ email, password, full_name, phone, roleId, autoConfirm, username });
    if (!result.ok) {
      const isDuplicate = result.status === 409 || result.body?.error === 'user_exists';
      if (isDuplicate && shopId) {
        const existingUser = await findExistingAppUser({ email, phone, username });

        if (existingUser?.id && existingUser?.auth_id) {
          const { data: existingMembership } = await supa
            .from('shop_memberships')
            .select('id')
            .eq('shop_id', shopId)
            .eq('auth_user_id', existingUser.auth_id)
            .limit(1)
            .maybeSingle();

          if (existingMembership?.id) {
            return res.status(409).json({
              error: 'user_exists',
              detail: 'This user already has access to this shop.'
            });
          }

          const membershipResult = await ensureShopMembership({
            shopId,
            authUserId: existingUser.auth_id,
            appUserId: existingUser.id,
            roleId,
            isActive: true,
            membershipStatus: autoConfirm ? 'active' : 'pending_verification',
            invitedBy: inviterAppUserId
          });

          if (!membershipResult.ok) {
            return res.status(500).json({
              error: 'membership_insert_error',
              detail: membershipResult.error?.message || 'Failed to assign the existing user to this shop.'
            });
          }

          return res.json({
            success: true,
            recoveredExistingUser: true,
            appUserId: existingUser.id,
            authUserId: existingUser.auth_id,
            membershipStatus: autoConfirm ? 'active' : 'pending_verification',
            verificationSent: false,
            verificationMessage: undefined
          });
        }
      }

      return res.status(result.status).json(result.body);
    }

    const membershipResult = await ensureShopMembership({
      shopId,
      authUserId: result.body.authUserId,
      appUserId: result.body.appUserId,
      roleId,
      isActive: true,
      membershipStatus: autoConfirm ? 'active' : 'pending_verification',
      invitedBy: inviterAppUserId
    });

    if (!membershipResult.ok) {
      await cleanupCreatedUser(result.body.authUserId);
      return res.status(500).json({
        error: 'membership_insert_error',
        detail: membershipResult.error?.message || 'Failed to assign the user to this shop.'
      });
    }

    const normalizedEmail = String(email || '').trim().toLowerCase();
    const wantsVerification = Boolean(normalizedEmail) && !autoConfirm;
    let verificationSent = false;
    let verificationMessage = '';

    if (wantsVerification) {
      try {
        const verificationLink = await generateVerificationLink(normalizedEmail, req);
        verificationSent = await sendVerificationEmail({
          email: normalizedEmail,
          fullName: full_name,
          verificationLink
        });
        verificationMessage = verificationSent
          ? `Verification email sent to ${normalizedEmail}.`
          : 'User created, but verification email could not be sent because Resend is not fully configured.';
      } catch (mailErr) {
        verificationMessage = 'User created, but verification email could not be sent.';
        console.warn('Verification email send failed:', mailErr?.message || mailErr);
      }
    }

    return res.json({
      ...result.body,
      membershipStatus: wantsVerification ? 'pending_verification' : 'active',
      verificationSent,
      verificationMessage: wantsVerification ? verificationMessage : undefined
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'server_error', detail: String(err) });
  }
});

app.post('/admin/user-availability', requireAdminAuth, async (req, res) => {
  try {
    const { username = '', email = '', shopId, excludeUserId } = req.body || {};
    const adminAccess = await ensureAdminAccessForShop(req, shopId);
    if (!adminAccess.ok) {
      return res.status(adminAccess.status).json(adminAccess.body);
    }

    const normalizedUsername = normalizeUsername(username);
    const normalizedEmail = String(email || '').trim().toLowerCase();
    const excludedId = Number(excludeUserId || 0) || null;

    const [usernameResult, emailResult, suggestedUsername] = await Promise.all([
      normalizedUsername
        ? supa.from('app_users').select('id').eq('username', normalizedUsername).limit(1).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      normalizedEmail
        ? supa.from('app_users').select('id').eq('email', normalizedEmail).limit(1).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      getSuggestedUsername(normalizedUsername, excludedId)
    ]);

    const usernameAvailable = !usernameResult.data || usernameResult.data.id === excludedId;
    const emailAvailable = !normalizedEmail || !emailResult.data || emailResult.data.id === excludedId;

    return res.json({
      username: normalizedUsername,
      email: normalizedEmail,
      usernameAvailable,
      emailAvailable,
      suggestedUsername: usernameAvailable ? normalizedUsername : suggestedUsername
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'server_error', detail: String(err) });
  }
});

app.post('/admin/resend-verification', requireAdminAuth, async (req, res) => {
  try {
    const { email, fullName = '', shopId } = req.body || {};
    const normalizedEmail = String(email || '').trim().toLowerCase();

    if (!normalizedEmail || !shopId) {
      return res.status(400).json({ error: 'email and shopId are required' });
    }

    const adminAccess = await ensureAdminAccessForShop(req, shopId);
    if (!adminAccess.ok) {
      return res.status(adminAccess.status).json(adminAccess.body);
    }

    const { data: targetUser, error: targetError } = await supa
      .from('app_users')
      .select('id, full_name, auth_id')
      .eq('email', normalizedEmail)
      .limit(1)
      .maybeSingle();

    if (targetError || !targetUser?.auth_id) {
      return res.status(404).json({ error: 'User was not found in this shop.' });
    }

    const { data: targetMembership, error: membershipError } = await supa
      .from('shop_memberships')
      .select('id')
      .eq('shop_id', shopId)
      .eq('app_user_id', targetUser.id)
      .limit(1)
      .maybeSingle();

    if (membershipError || !targetMembership?.id) {
      return res.status(404).json({ error: 'User was not found in this shop.' });
    }

    const verificationLink = await generateVerificationLink(normalizedEmail, req);
    await sendVerificationEmail({
      email: normalizedEmail,
      fullName: fullName || targetUser.full_name,
      verificationLink
    });

    return res.json({
      success: true,
      message: `Verification email sent to ${normalizedEmail}.`
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({
      error: 'verification_email_failed',
      detail: err?.message || String(err)
    });
  }
});

app.post('/admin/update-shop-profile', requireAdminAuth, async (req, res) => {
  try {
    const { shopId, name, slug } = req.body || {};
    const normalizedName = String(name || '').trim();

    if (!shopId || !normalizedName) {
      return res.status(400).json({ error: 'shopId and name are required' });
    }

    const adminAccess = await ensureAdminAccessForShop(req, shopId);
    if (!adminAccess.ok) {
      return res.status(adminAccess.status).json(adminAccess.body);
    }

    const normalizedSlug = normalizeShopSlug(slug || normalizedName);
    if (!normalizedSlug) {
      return res.status(400).json({ error: 'Invalid shop slug' });
    }

    const { data, error } = await supa.from('shops')
      .update({
        name: normalizedName,
        slug: normalizedSlug,
        updated_at: new Date().toISOString()
      })
      .eq('id', shopId)
      .select('id, name, slug')
      .single();

    if (error) {
      if (String(error.code) === '23505') {
        return res.status(409).json({
          error: 'duplicate_shop_name_or_slug',
          detail: 'That business name or slug is already used by another shop.'
        });
      }

      return res.status(500).json({
        error: 'shop_update_failed',
        detail: error.message || 'Could not update this shop profile.'
      });
    }

    return res.json({
      success: true,
      shopId: data?.id || shopId,
      shopName: data?.name || normalizedName,
      shopSlug: data?.slug || normalizedSlug
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'server_error', detail: String(err) });
  }
});

app.post('/public/register', async (req, res) => {
  try {
    const { email, password, full_name, phone = '', username } = req.body;
    if (!email || !password || !full_name || !phone) {
      return res.status(400).json({ error: 'email,password,full_name,phone required' });
    }

    const result = await createAuthAndAppUser({
      email,
      password,
      full_name,
      phone,
      roleId: null,
      autoConfirm: false,
      username: username || undefined,
      createAppUser: false
    });

    if (!result.ok) {
      return res.status(result.status).json(result.body);
    }

    let emailSent = false;
    let emailError = '';
    try {
      const normalizedEmail = email.trim().toLowerCase();
      const verificationLink = await generateVerificationLink(normalizedEmail, req);
      emailSent = await sendVerificationEmail({
        email: normalizedEmail,
        fullName: full_name.trim(),
        verificationLink
      });
    } catch (mailErr) {
      emailError = String(mailErr?.message || mailErr || 'Email send failed');
      console.warn('Signup email could not be sent:', emailError);
    }

    return res.json({ ...result.body, emailSent, emailError: emailSent ? undefined : emailError || 'Email sender is not configured.' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'server_error', detail: String(err) });
  }
});

app.post('/public/password-reset', async (req, res) => {
  const normalizedEmail = String(req.body?.email || '').trim().toLowerCase();

  if (!normalizedEmail) {
    return res.status(400).json({ error: 'email is required' });
  }

  try {
    const passwordResetLink = await generatePasswordResetLink(normalizedEmail, req);
    await sendPasswordResetEmail({
      email: normalizedEmail,
      passwordResetLink
    });
  } catch (err) {
    // Do not reveal whether an email is registered. Log the operational error
    // server-side while returning the same response for every valid request.
    console.warn('Password reset email could not be sent:', err?.message || err);
  }

  return res.json({
    success: true,
    message: `If an account exists for ${normalizedEmail}, a password reset link has been sent.`
  });
});

app.delete('/admin/delete-user/:authId', requireAdminAuth, async (req, res) => {
  try {
    const { authId } = req.params;
    const shopId = String(req.query.shopId || req.body?.shopId || '').trim();
    if (!authId) return res.status(400).json({ error: 'authId required' });

    const adminAccess = await ensureAdminAccessForShop(req, shopId);
    if (!adminAccess.ok) {
      return res.status(adminAccess.status).json(adminAccess.body);
    }

    if (authId === req.authUserId) {
      return res.status(400).json({ error: 'cannot_delete_self' });
    }

    const { data: membership, error: membershipError } = await supa
      .from('shop_memberships')
      .select('id, auth_user_id, app_user_id, is_owner')
      .eq('shop_id', shopId)
      .eq('auth_user_id', authId)
      .maybeSingle();

    if (membershipError || !membership) {
      return res.status(404).json({ error: 'membership_not_found' });
    }

    if (membership.is_owner) {
      return res.status(403).json({ error: 'cannot_delete_owner' });
    }

    const { error: membershipDeleteError } = await supa
      .from('shop_memberships')
      .delete()
      .eq('id', membership.id);

    if (membershipDeleteError) {
      return res.status(400).json({ error: 'delete_failed', detail: membershipDeleteError.message });
    }

    const { data: remainingMembership } = await supa
      .from('shop_memberships')
      .select('id')
      .eq('auth_user_id', authId)
      .limit(1)
      .maybeSingle();

    if (remainingMembership?.id) {
      return res.json({ success: true, removedFromShop: true, deletedAuthUser: false });
    }

    const { error: appUserError } = await supa.from('app_users').delete().eq('auth_id', authId);
    if (appUserError) {
      console.error('Failed to delete app_users row:', appUserError);
      return res.status(400).json({ error: 'delete_failed', detail: appUserError.message });
    }

    const { error: authError } = await supa.auth.admin.deleteUser(authId);
    if (authError) {
      console.error('Failed to delete auth user:', authError);
      return res.status(400).json({ error: 'delete_failed', detail: authError.message });
    }

    return res.json({ success: true, removedFromShop: true, deletedAuthUser: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'server_error', detail: String(err) });
  }
});

app.post('/admin/update-batch-product-price', requireAdminAuth, async (req, res) => {
  try {
    const { batchProductId, preorderPrice, stockPrice, actorUserId } = req.body;
    
    if (!batchProductId) {
      return res.status(400).json({ error: 'batchProductId required' });
    }

    const access = await ensureAdminAccessForBatchProduct(req, batchProductId);
    if (!access.ok) {
      return res.status(access.status).json(access.body);
    }
    const batchProduct = access.batchProduct;

    const oldPreorderPrice = batchProduct.preorder_price;
    const oldStockPrice = batchProduct.stock_price;

    // 2) Update the batch_product prices
    const { error: updateError } = await supa
      .from('batch_products')
      .update({
        preorder_price: preorderPrice !== undefined ? preorderPrice : oldPreorderPrice,
        stock_price: stockPrice !== undefined ? stockPrice : oldStockPrice
      })
      .eq('id', batchProductId);

    if (updateError) {
      return res.status(500).json({ error: 'Failed to update batch_product', detail: updateError });
    }

    // 3) Find all order_items using this batch_product and get their orders
    const { data: orderItems, error: oiError } = await supa
      .from('order_items')
      .select('id, order_id, quantity, batch_product_id')
      .eq('batch_product_id', batchProductId);

    if (oiError) {
      return res.status(500).json({ error: 'Failed to fetch order_items', detail: oiError });
    }

    // 4) Update all affected order_items with new unit_price
    const newPrice = preorderPrice !== undefined ? preorderPrice : oldPreorderPrice;
    let affectedOrderCount = 0;

    if (orderItems && orderItems.length > 0) {
      const orderIds = [...new Set(orderItems.map(oi => oi.order_id))];
      affectedOrderCount = orderIds.length;

      // Batch update all order items
      for (const item of orderItems) {
        const newSubtotal = +(item.quantity * newPrice).toFixed(2);
        await supa
          .from('order_items')
          .update({
            unit_price: newPrice,
            subtotal: newSubtotal
          })
          .eq('id', item.id);
      }

      const actorResult = req.authUserId
        ? await supa.from('app_users').select('id').eq('auth_id', req.authUserId).maybeSingle()
        : { data: null };
      const actorAppUserId = actorResult.data?.id || actorUserId || null;

      if (actorAppUserId) {
        await supa.from('audit_log').insert({
          shop_id: batchProduct.shop_id,
          actor_user_id: actorAppUserId,
          action: 'UPDATE_BATCH_PRODUCT_PRICE',
          entity_table: 'batch_products',
          entity_id: batchProductId,
          before_data: {
            preorder_price: oldPreorderPrice,
            stock_price: oldStockPrice
          },
          after_data: {
            preorder_price: preorderPrice !== undefined ? preorderPrice : oldPreorderPrice,
            stock_price: stockPrice !== undefined ? stockPrice : oldStockPrice
          },
          metadata: {
            affected_orders: affectedOrderCount,
            order_ids: orderIds
          }
        });
      }
    }

    return res.json({
      success: true,
      affectedOrderCount,
      message: `Price updated. ${affectedOrderCount} order(s) recalculated.`
    });

  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'server_error', detail: String(err) });
  }
});

// Calculate orders that will be affected by a price change (for preview)
app.post('/admin/preview-price-change', requireAdminAuth, async (req, res) => {
  try {
    const { batchProductId, newPrice } = req.body;
    
    if (!batchProductId || newPrice === undefined) {
      return res.status(400).json({ error: 'batchProductId and newPrice required' });
    }

    const access = await ensureAdminAccessForBatchProduct(req, batchProductId);
    if (!access.ok) {
      return res.status(access.status).json(access.body);
    }
    const batchProduct = access.batchProduct;

    const { data: product } = await supa
      .from('products')
      .select('name')
      .eq('id', batchProduct.product_id)
      .maybeSingle();

    // Find affected orders
    const { data: orderItems } = await supa
      .from('order_items')
      .select('id, order_id, quantity, unit_price, subtotal')
      .eq('batch_product_id', batchProductId);

    if (!orderItems || orderItems.length === 0) {
      return res.json({
        batchProductId,
        productName: product?.name,
        currentPrice: batchProduct.preorder_price,
        newPrice,
        affectedOrdersCount: 0,
        affectedOrders: [],
        totalCostChange: 0
      });
    }

    // Calculate cost changes
    let totalCostChange = 0;
    const affectedOrderIds = new Set();
    const orderChanges = [];

    for (const item of orderItems) {
      const oldCost = item.quantity * item.unit_price;
      const newCost = item.quantity * newPrice;
      const costChange = newCost - oldCost;
      totalCostChange += costChange;
      affectedOrderIds.add(item.order_id);
      
      orderChanges.push({
        orderItemId: item.id,
        orderId: item.order_id,
        quantity: item.quantity,
        oldPrice: item.unit_price,
        newPrice,
        oldCost,
        newCost,
        costChange
      });
    }

    // Get customer info for affected orders
    const orderIdsArray = Array.from(affectedOrderIds);
    const { data: orders } = await supa
      .from('orders')
      .select('id, customer_id, customer:customer_id(name)')
      .in('id', orderIdsArray);

    return res.json({
      success: true,
      batchProductId,
      productName: product?.name,
      currentPrice: batchProduct.preorder_price,
      newPrice,
      affectedOrdersCount: orderIdsArray.length,
      affectedOrders: orders || [],
      totalAffectedItems: orderItems.length,
      totalCostChange: +(totalCostChange).toFixed(2),
      orderChanges
    });

  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'server_error', detail: String(err) });
  }
});

app.get('/', (req, res) => res.send('Batch Commerce Admin API'));

app.listen(PORT, () => console.log(`Admin API listening on port ${PORT}`));
