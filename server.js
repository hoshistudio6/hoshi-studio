
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const cloudinary = require('cloudinary').v2;
const multer = require('multer');

const root = __dirname;
const dataDir = path.join(root, 'data');
const port = process.env.PORT || 3000;
const adminPassword = process.env.ADMIN_PASSWORD || 'hoshi-admin';
const sessions = new Set();

if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const productsFile = path.join(dataDir, 'products.json');
const ordersFile = path.join(dataDir, 'orders.json');

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp'];

    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only JPG, PNG, and WebP images are allowed.'));
    }
  }
}).single('image');

function parseUpload(req, res) {
  return new Promise((resolve, reject) => {
    upload(req, res, error => {
      if (error) reject(error);
      else resolve(req.file);
    });
  });
}

const starterProducts = [
  ['moonlight-pearl-necklace','Moonlight Pearl Necklace','Jewellery',1299,'https://images.unsplash.com/photo-1515562141207-7a88fb7ce338?auto=format&fit=crop&w=800&q=80','An elegant pearl-inspired necklace designed for everyday style and special occasions.'],
  ['classic-gold-earrings','Classic Gold Earrings','Jewellery',899,'https://images.unsplash.com/photo-1535632066927-ab7c9ab60908?auto=format&fit=crop&w=800&q=80','Simple and elegant earrings that add a refined touch to any outfit.'],
  ['red-heart-pendant','Red Heart Pendant','Jewellery',749,'https://images.unsplash.com/photo-1599643478518-a784e5dc4c8f?auto=format&fit=crop&w=800&q=80','A cute heart-inspired pendant made for gifting or keeping for yourself.'],
  ['vintage-charm-bracelet','Vintage Charm Bracelet','Jewellery',1099,'https://images.unsplash.com/photo-1573408301185-9146fe634ad0?auto=format&fit=crop&w=800&q=80','A charming bracelet with a timeless vintage-inspired appearance.'],
  ['ceramic-cat','Decorative Ceramic Cat','Artifacts',1599,'https://images.unsplash.com/photo-1581783898377-1c85bf937427?auto=format&fit=crop&w=800&q=80','A decorative art piece designed to bring character to your room.'],
  ['table-artifact','Handcrafted Table Artifact','Artifacts',1899,'https://images.unsplash.com/photo-1610701596007-11502861dcfa?auto=format&fit=crop&w=800&q=80','A handcrafted decorative artifact for desks, shelves and living spaces.'],
  ['miniature-sculpture','Miniature Decorative Sculpture','Artifacts',2299,'https://images.unsplash.com/photo-1577083552431-6e5fd01988b5?auto=format&fit=crop&w=800&q=80','A unique miniature sculpture that works beautifully as a statement decor piece.'],
  ['artisan-bowl','Artisan Decorative Bowl','Artifacts',1399,'https://images.unsplash.com/photo-1610701596061-2ecf227c7d6b?auto=format&fit=crop&w=800&q=80','A decorative artisan-style bowl perfect for modern interiors.']
].map(([id,name,category,price,image,description]) => ({
  id,
  name,
  category,
  price,
  image,
  description,
  badge: 'NEW',
  active: true
}));

function read(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

if (!fs.existsSync(productsFile)) {
  fs.writeFileSync(productsFile, JSON.stringify(starterProducts, null, 2));
}

if (!fs.existsSync(ordersFile)) {
  fs.writeFileSync(ordersFile, '[]');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL
    ? { rejectUnauthorized: false }
    : undefined
});

function send(res, status, data) {
  if (res.headersSent) return;

  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });

  res.end(JSON.stringify(data));
}

function parse(req) {
  return new Promise(resolve => {
    let raw = '';

    req.on('data', chunk => {
      raw += chunk;
    });

    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

function signedIn(req) {
  const cookie = req.headers.cookie || '';

  const token = cookie.split(';')
    .map(part => part.trim())
    .find(part => part.startsWith('hoshi_session='))
    ?.slice('hoshi_session='.length);

  return Boolean(token && sessions.has(token));
}

function needsLogin(req, res) {
  if (!signedIn(req)) {
    send(res, 401, { error: 'Please sign in' });
    return true;
  }

  return false;
}

function staticFile(res, target) {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript',
    '.css': 'text/css',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml'
  };

  fs.readFile(target, (error, file) => {
    if (error) {
      res.writeHead(404);
      return res.end('Not found');
    }

    res.writeHead(200, {
      'Content-Type': types[path.extname(target)] || 'application/octet-stream'
    });

    res.end(file);
  });
}

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL
    )
  `);

  const oldProducts = read(productsFile, starterProducts);

  for (const product of oldProducts) {
    await pool.query(
      `INSERT INTO products (id, data)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [String(product.id), JSON.stringify(product)]
    );
  }

  const oldOrders = read(ordersFile, []);

  for (const order of oldOrders) {
    await pool.query(
      `INSERT INTO orders (id, data)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [String(order.id), JSON.stringify(order)]
    );
  }

  console.log('PostgreSQL connected; existing data imported safely.');
}

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  // Cloudinary image upload
  if (pathname === '/api/admin/upload-image' && req.method === 'POST') {
    if (needsLogin(req, res)) return;

    if (
      !process.env.CLOUDINARY_CLOUD_NAME ||
      !process.env.CLOUDINARY_API_KEY ||
      !process.env.CLOUDINARY_API_SECRET
    ) {
      return send(res, 503, {
        error: 'Image upload is not configured.'
      });
    }

    try {
      const file = await parseUpload(req, res);

      if (!file) {
        return send(res, 400, {
          error: 'Please select an image.'
        });
      }

      const result = await cloudinary.uploader.upload(
        `data:${file.mimetype};base64,${file.buffer.toString('base64')}`,
        {
          folder: 'hoshi-studio/products',
          resource_type: 'image'
        }
      );

      return send(res, 200, {
        url: result.secure_url
      });

    } catch (error) {
      console.error('Image upload error:', error.message);

      return send(res, 400, {
        error: error.message || 'Image upload failed.'
      });
    }
  }

  // Public products
  if (pathname === '/api/products' && req.method === 'GET') {
    const result = await pool.query(
      'SELECT data FROM products ORDER BY id'
    );

    return send(
      res,
      200,
      result.rows.map(row => row.data).filter(p => p.active)
    );
  }

  // Customer order creation
  if (pathname === '/api/orders' && req.method === 'POST') {
    const body = await parse(req);

    if (
      !body.customer?.name ||
      !body.customer?.phone ||
      !body.items?.length
    ) {
      return send(res, 400, {
        error: 'Please complete your delivery details.'
      });
    }

    const order = {
      id: `HS-${Date.now().toString().slice(-7)}`,
      createdAt: new Date().toISOString(),
      status: 'Pending',
      paymentMethod: body.paymentMethod || 'UPI',
      customer: body.customer,
      items: body.items,
      total: Number(body.total) || 0
    };

    await pool.query(
      `INSERT INTO orders (id, data) VALUES ($1, $2::jsonb)`,
      [order.id, JSON.stringify(order)]
    );

    return send(res, 201, { order });
  }

  // Customer order tracking
  // Only limited order information is returned.
  if (pathname === '/api/track-order' && req.method === 'GET') {
    const orderId = (url.searchParams.get('id') || '').trim();

    if (!/^HS-[A-Za-z0-9-]{1,30}$/i.test(orderId)) {
      return send(res, 400, {
        error: 'Please enter a valid Order ID.'
      });
    }

    const result = await pool.query(
      'SELECT data FROM orders WHERE id = $1',
      [orderId]
    );

    if (!result.rows.length) {
      return send(res, 404, {
        error: 'Order not found. Please check your Order ID.'
      });
    }

    const order = result.rows[0].data;

    return send(res, 200, {
      orderId: order.id,
      createdAt: order.createdAt,
      status: order.status || 'Pending'
    });
  }

  // Admin login
  if (pathname === '/api/admin/login' && req.method === 'POST') {
    const body = await parse(req);

    if (body.password !== adminPassword) {
      return send(res, 401, {
        error: 'Incorrect password'
      });
    }

    const token = crypto.randomBytes(32).toString('hex');
    sessions.add(token);

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': `hoshi_session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/`
    });

    return res.end('{"ok":true}');
  }

  // Admin logout
  if (pathname === '/api/admin/logout' && req.method === 'POST') {
    const cookie = req.headers.cookie || '';

    const token = cookie.split(';')
      .map(part => part.trim())
      .find(part => part.startsWith('hoshi_session='))
      ?.slice('hoshi_session='.length);

    if (token) sessions.delete(token);

    res.writeHead(200, {
      'Set-Cookie': 'hoshi_session=; HttpOnly; Secure; SameSite=Lax; Max-Age=0; Path=/'
    });

    return res.end();
  }

  // Admin products list
  if (pathname === '/api/admin/products' && req.method === 'GET') {
    if (needsLogin(req, res)) return;

    const result = await pool.query(
      'SELECT data FROM products ORDER BY id'
    );

    return send(res, 200, result.rows.map(row => row.data));
  }

  // Add or edit product
  if (pathname === '/api/admin/products' && req.method === 'POST') {
    if (needsLogin(req, res)) return;

    const body = await parse(req);

    const product = {
      id: body.id || crypto.randomUUID(),
      name: body.name || 'Untitled product',
      category: body.category || 'Jewellery',
      price: Number(body.price) || 0,
      image: body.image || '',
      description: body.description || '',
      badge: body.badge || 'NEW',
      active: body.active !== false
    };

    await pool.query(
      `INSERT INTO products (id, data)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
      [product.id, JSON.stringify(product)]
    );

    return send(res, 200, product);
  }

  // Delete product
  if (
    pathname.startsWith('/api/admin/products/') &&
    req.method === 'DELETE'
  ) {
    if (needsLogin(req, res)) return;

    const id = decodeURIComponent(pathname.split('/').pop());

    await pool.query(
      'DELETE FROM products WHERE id = $1',
      [id]
    );

    return send(res, 200, { ok: true });
  }

  // Update order status
  if (
    pathname.startsWith('/api/admin/orders/') &&
    pathname.endsWith('/status') &&
    req.method === 'POST'
  ) {
    if (needsLogin(req, res)) return;

    const body = await parse(req);

    const allowedStatuses = [
      'Pending',
      'Processing',
      'Shipped',
      'Delivered',
      'Cancelled'
    ];

    if (!allowedStatuses.includes(body.status)) {
      return send(res, 400, {
        error: 'Invalid order status.'
      });
    }

    const id = decodeURIComponent(
      pathname.split('/').slice(-2, -1)[0]
    );

    const result = await pool.query(
      'SELECT data FROM orders WHERE id = $1',
      [id]
    );

    if (!result.rows.length) {
      return send(res, 404, {
        error: 'Order not found.'
      });
    }

    const updatedOrder = {
      ...result.rows[0].data,
      status: body.status
    };

    await pool.query(
      'UPDATE orders SET data = $1::jsonb WHERE id = $2',
      [JSON.stringify(updatedOrder), id]
    );

    return send(res, 200, {
      ok: true,
      order: updatedOrder
    });
  }

  // Admin orders list
  if (pathname === '/api/admin/orders' && req.method === 'GET') {
    if (needsLogin(req, res)) return;

    const result = await pool.query(
      `SELECT data FROM orders ORDER BY data->>'createdAt' DESC`
    );

    return send(res, 200, result.rows.map(row => row.data));
  }

  // Static files
  const target = pathname === '/'
    ? path.join(root, 'index.html')
    : path.resolve(root, '.' + pathname);

  if (
    !target.startsWith(root + path.sep) &&
    target !== path.join(root, 'index.html')
  ) {
    res.writeHead(403);
    return res.end();
  }

  staticFile(res, target);
}

async function start() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is missing in Render Environment.');
  }

  await initializeDatabase();

  http.createServer((req, res) => {
    handleRequest(req, res).catch(error => {
      console.error('Request error:', error.message);

      send(res, 500, {
        error: 'Server error. Please try again.'
      });
    });
  }).listen(port, '0.0.0.0', () => {
    console.log(`Hoshi Studio running on port ${port}`);
  });
}

start().catch(error => {
  console.error('Startup failed:', error);
  process.exit(1);
});
