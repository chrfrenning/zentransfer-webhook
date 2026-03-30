import { randomUUID } from 'node:crypto';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/') {
      return handleGallery(request, env);
    }

    if (request.method === 'GET' && url.pathname.startsWith('/photo/')) {
      return handlePhoto(request, env, url);
    }

    if (request.method === 'POST' && url.pathname === '/') {
      return handleUpload(request, env);
    }

    if (request.method === 'POST' && url.pathname === '/webhook') {
      return handleWebhook(request, env);
    }

    return new Response('Not Found', { status: 404 });
  },
};

const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100 MB

async function handlePhoto(request, env, url) {
  const key = decodeURIComponent(url.pathname.slice('/photo/'.length));

  if (!key) {
    return new Response('Missing photo key', { status: 400 });
  }

  const object = await env.PHOTOSTORE.get(key);

  if (!object) {
    return new Response('Not Found', { status: 404 });
  }

  const contentType = object.httpMetadata?.contentType || 'application/octet-stream';

  return new Response(object.body, {
    status: 200,
    headers: { 'Content-Type': contentType },
  });
}

async function handleGallery(request, env) {
  // collect all objects via cursor pagination
  const objects = [];
  let cursor;

  do {
    const listResult = await env.PHOTOSTORE.list(cursor ? { cursor } : {});
    objects.push(...listResult.objects);
    cursor = listResult.truncated ? listResult.cursor : undefined;
  } while (cursor);

  // sort newest to oldest by upload date
  objects.sort((a, b) => {
    const ta = a.uploaded ? new Date(a.uploaded).getTime() : 0;
    const tb = b.uploaded ? new Date(b.uploaded).getTime() : 0;
    return tb - ta;
  });

  const photoItems = objects
    .map((obj) => {
      const name = obj.key;
      const uploaded = obj.uploaded ? new Date(obj.uploaded).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : 'Unknown';
      const size = obj.size != null ? formatBytes(obj.size) : '';
      return `
      <figure class="photo-card">
        <a href="/photo/${encodeURIComponent(name)}" target="_blank">
          <img src="/photo/${encodeURIComponent(name)}" alt="${escapeHtml(name)}" loading="lazy" />
        </a>
        <figcaption>
          <span class="photo-name">${escapeHtml(name)}</span>
          <span class="photo-meta">${escapeHtml(uploaded)}${size ? ' &mdash; ' + escapeHtml(size) : ''}</span>
        </figcaption>
      </figure>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Photo Gallery</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, sans-serif; background: #111; color: #eee; padding: 1.5rem; }
    h1 { font-size: 1.5rem; margin-bottom: 1.5rem; }
    .gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 1rem; }
    .photo-card { background: #1e1e1e; border-radius: 8px; overflow: hidden; }
    .photo-card img { width: 100%; height: 180px; object-fit: cover; display: block; }
    figcaption { padding: 0.5rem 0.75rem; }
    .photo-name { display: block; font-size: 0.8rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .photo-meta { display: block; font-size: 0.7rem; color: #888; margin-top: 0.2rem; }
    .empty { color: #888; margin-top: 2rem; }
  </style>
</head>
<body>
  <h1>Photo Gallery</h1>
  ${objects.length === 0 ? '<p class="empty">No photos yet.</p>' : `<div class="gallery">${photoItems}</div>`}
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeFilename(originalName) {
  let filename = originalName.split('/').pop() || '';
  filename = filename.replace(/[^A-Za-z0-9._-]/g, '_');
  if (!filename || filename === '.' || filename === '..' || filename.startsWith('.')) {
    return null;
  }
  return filename;
}

async function storeFile(env, filename, data, contentType) {
  const key = `${randomUUID()}-${filename}`;
  await env.PHOTOSTORE.put(key, data, {
    httpMetadata: { contentType: contentType || 'application/octet-stream' },
  });
  return key;
}

async function handleUpload(request, env) {
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.includes('multipart/form-data')) {
    return new Response('Expected multipart/form-data', { status: 415 });
  }

  let formData;
  try {
    formData = await request.formData();
  } catch {
    return new Response('Could not parse form data', { status: 400 });
  }

  const saved = [];
  const errors = [];

  for (const [, value] of formData.entries()) {
    // skip non-file fields
    if (!(value instanceof File)) {
      continue;
    }

    const file = value;
    const filename = sanitizeFilename(file.name || '');
    if (!filename) {
      errors.push({ name: file.name, error: 'Invalid filename' });
      continue;
    }

    if (file.size > MAX_FILE_SIZE) {
      errors.push({ name: filename, error: `File too large (limit: ${MAX_FILE_SIZE} bytes)` });
      continue;
    }

    let data;
    try {
      data = await file.arrayBuffer();
    } catch {
      errors.push({ name: filename, error: 'Could not read file data' });
      continue;
    }

    if (data.byteLength > MAX_FILE_SIZE) {
      errors.push({ name: filename, error: `File too large (limit: ${MAX_FILE_SIZE} bytes)` });
      continue;
    }

    let key;
    try {
      key = await storeFile(env, filename, data, file.type);
    } catch (err) {
      errors.push({ name: filename, error: `Storage failed: ${err.message}` });
      continue;
    }

    saved.push({ name: filename, saved_to: key });
  }

  if (saved.length === 0 && errors.length === 0) {
    return new Response('No files found in request', { status: 400 });
  }

  const status = errors.length > 0 && saved.length === 0 ? 422 : 200;
  return new Response(JSON.stringify({ ok: saved.length > 0, saved, errors }, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function handleWebhook(request, env) {
  // receive raw POST body
  let raw;
  try {
    raw = await request.text();
  } catch {
    return new Response('Could not read request body', { status: 400 });
  }

  if (!raw) {
    return new Response('Empty request body', { status: 400 });
  }

  // decode JSON
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return new Response('Invalid JSON', { status: 400 });
  }

  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return new Response('Invalid JSON', { status: 400 });
  }

  // basic validation
  if (!data.url || !data.name) {
    return new Response('Missing required fields: url or name', { status: 400 });
  }

  // validate id type if present
  const id = data.id ?? null;
  if (id !== null && typeof id !== 'string' && typeof id !== 'number') {
    return new Response('Invalid type for field: id', { status: 400 });
  }

  const fileUrl = data.url;

  // validate URL scheme to prevent SSRF
  let parsedUrl;
  try {
    parsedUrl = new URL(fileUrl);
  } catch {
    return new Response('Invalid URL', { status: 400 });
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return new Response('URL must use http or https', { status: 400 });
  }

  const originalName = data.name;

  // sanitize filename
  const filename = sanitizeFilename(originalName);
  if (!filename) {
    return new Response('Invalid filename', { status: 400 });
  }

  // download file
  let downloadResponse;
  try {
    downloadResponse = await fetch(fileUrl, {
      headers: { 'User-Agent': 'ZenTransferWebhookReceiver/1.0' },
      redirect: 'follow',
    });
  } catch (err) {
    return new Response(`Download failed: ${err.message}`, { status: 500 });
  }

  if (!downloadResponse.ok) {
    return new Response(`Download failed: HTTP ${downloadResponse.status}`, { status: 500 });
  }

  const httpCode = downloadResponse.status;

  // check content length before downloading
  const contentLength = downloadResponse.headers.get('content-length');
  if (contentLength !== null && parseInt(contentLength, 10) > MAX_FILE_SIZE) {
    return new Response(`File too large (limit: ${MAX_FILE_SIZE} bytes)`, { status: 413 });
  }

  const fileData = await downloadResponse.arrayBuffer();

  if (fileData.byteLength > MAX_FILE_SIZE) {
    return new Response(`File too large (limit: ${MAX_FILE_SIZE} bytes)`, { status: 413 });
  }

  // store in R2
  let key;
  try {
    key = await storeFile(env, filename, fileData, downloadResponse.headers.get('content-type'));
  } catch (err) {
    return new Response(`Storage failed: ${err.message}`, { status: 500 });
  }

  return new Response(
    JSON.stringify(
      {
        ok: true,
        saved_to: key,
        http_code: httpCode,
        id: id,
        name: filename,
      },
      null,
      2
    ),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }
  );
}
