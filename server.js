
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const cloudinary = require('cloudinary').v2;
const multer = require('multer');
const Razorpay = require('razorpay');

const root = __dirname;
const dataDir = path.join(root, 'data');
const port = process.env.PORT || 3000;
const adminPassword = process.env.ADMIN_PASSWORD || 'hoshi-admin';
const sessions = new Set();

if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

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
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Only JPG, PNG, and WebP images are allowed.'));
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

// RAZORPAY TEST MODE ONLY
const razorpay = (
  process.env.RAZORPAY_KEY_ID &&
  process.env.RAZORPAY_KEY_ID.startsWith('rzp_test_') &&
  process.env.RAZORPAY_KEY_SECRET
) ? new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET
}) : null;

function read(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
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

      if (raw.length > 1024 * 1024) {
        raw = '';
        req.destroy();
      }
    });

    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch {
        resolve({});
      }
    });

    req.on('error', () => resolve({}));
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
    '.svg': 'image/svg+xml',
    '.mp4': 'video/mp4'
  };

  fs.readFile(target, (error, file) => {
    if (error) {
      res.writeHead(404);
      return res.end('Not found');
    }

    res.writeHead(200, {
      'Content-Type':
        types[path.extname(target)] || 'application/octet-stream'
    });

    res.end(file);
  });
}

function makeOrderId() {
  return `HS-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function validCustomer(customer) {
  return customer &&
    typeof customer.name === 'string' &&
    customer.name.trim().length >= 2 &&
    typeof customer.phone === 'string' &&
    customer.phone.trim().length >= 8;
}

async function getVerifiedItems(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 30) {
    throw new Error('Your cart is empty or contains too many items.');
  }

  const verified = [];

  for (const item of items) {
    const id = String(item.id || item.productId || '').trim();
    const quantity = Number(item.quantity);

    if (
      !id ||
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > 20
    ) {
      throw new Error('One or more cart items are invalid.');
    }

    const result = await pool.query(
      'SELECT data FROM products WHERE id = $1',
      [id]
    );

    if (!result.rows.length) {
      throw new Error('A product in your cart is no longer available.');
    }

    const product = result.rows[0].data;

    if (product.active === false) {
      throw new Error(
        `${product.name || 'A product'} is currently unavailable.`
      );
    }

    const price = Number(product.price);

    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(
        'A product has an invalid price. Please contact the store.'
      );
    }

    verified.push({
      id: String(product.id),
      name: String(product.name),
      price,
      image: String(product.image || ''),
      quantity
    });
  }

  const totalPaise = verified.reduce(
    (sum, item) =>
      sum + Math.round(item.price * 100) * item.quantity,
    0
  );

  if (!Number.isSafeInteger(totalPaise) || totalPaise < 100) {
    throw new Error('The order total is invalid.');
  }

  return {
    items: verified,
    total: Number((totalPaise / 100).toFixed(2)),
    totalPaise
  };
}

async function saveOrder(order) {
  await pool.query(
    'INSERT INTO orders (id, data) VALUES ($1, $2::jsonb)',
    [order.id, JSON.stringify(order)]
  );
}

// DATABASE INITIALIZATION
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

  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_migrations (
      name TEXT PRIMARY KEY,
      completed_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  const migration = await pool.query(
    'SELECT name FROM app_migrations WHERE name = $1',
    ['remove-old-products']
  );

  if (migration.rows.length === 0) {
    await pool.query('DELETE FROM products');

    await pool.query(
      'INSERT INTO app_migrations (name) VALUES ($1)',
      ['remove-old-products']
    );

    console.log('Old products removed successfully.');
  } else {
    console.log('Old product cleanup already completed.');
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

  console.log(
    'PostgreSQL connected; product cleanup completed safely.'
  );
}

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  // CLOUDINARY IMAGE UPLOAD
  if (
    pathname === '/api/admin/upload-image' &&
    req.method === 'POST'
  ) {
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

  // PUBLIC PRODUCTS
  if (
    pathname === '/api/products' &&
    req.method === 'GET'
  ) {
    const result = await pool.query(
      'SELECT data FROM products ORDER BY id'
    );

    return send(
      res,
      200,
      result.rows.map(row => row.data).filter(p => p.active)
    );
  }

  // CREATE RAZORPAY TEST PAYMENT ORDER
  if (
    pathname === '/api/payment/create-order' &&
    req.method === 'POST'
  ) {
    if (!razorpay) {
      return send(res, 503, {
        error: 'Razorpay Test Mode is not configured. Check the TEST key environment variables.'
      });
    }

    const body = await parse(req);

    if (!validCustomer(body.customer)) {
      return send(res, 400, {
        error: 'Please complete your name and phone number.'
      });
    }

    try {
      const cart = await getVerifiedItems(body.items);
      const orderId = makeOrderId();

      const rpOrder = await razorpay.orders.create({
        amount: cart.totalPaise,
        currency: 'INR',
        receipt: orderId.slice(0, 40)
      });

      const order = {
        id: orderId,
        createdAt: new Date().toISOString(),
        status: 'Pending',
        paymentMethod: body.paymentMethod || 'Online',
        paymentStatus: 'Created',
        customer: body.customer,
        items: cart.items,
        total: cart.total,
        razorpayOrderId: rpOrder.id
      };

      await saveOrder(order);

      return send(res, 201, {
        keyId: process.env.RAZORPAY_KEY_ID,
        razorpayOrderId: rpOrder.id,
        amount: rpOrder.amount,
        currency: rpOrder.currency,
        orderId
      });
    } catch (error) {
      console.error(
        'Create payment order error:',
        error.message
      );

      return send(res, 400, {
        error: error.message || 'Could not start payment.'
      });
    }
  }

  // VERIFY RAZORPAY PAYMENT
  if (
    pathname === '/api/payment/verify' &&
    req.method === 'POST'
  ) {
    if (!razorpay) {
      return send(res, 503, {
        error: 'Razorpay Test Mode is not configured.'
      });
    }

    const body = await parse(req);

    const rpOrderId = String(body.razorpay_order_id || '');
    const paymentId = String(body.razorpay_payment_id || '');
    const signature = String(body.razorpay_signature || '');

    if (!rpOrderId || !paymentId || !signature) {
      return send(res, 400, {
        error: 'Payment verification details are incomplete.'
      });
    }

    try {
      const result = await pool.query(
        `SELECT id, data FROM orders
         WHERE data->>'razorpayOrderId' = $1`,
        [rpOrderId]
      );

      if (!result.rows.length) {
        return send(res, 404, {
          error: 'Matching order was not found.'
        });
      }

      const orderId = result.rows[0].id;
      const order = result.rows[0].data;

      if (order.paymentStatus === 'Paid') {
        return send(res, 200, {
          ok: true,
          order
        });
      }

      const expected = crypto
        .createHmac(
          'sha256',
          process.env.RAZORPAY_KEY_SECRET
        )
        .update(`${rpOrderId}|${paymentId}`)
        .digest('hex');

      const expectedBuffer = Buffer.from(expected, 'hex');
      const receivedBuffer = Buffer.from(signature, 'hex');

      if (
        expectedBuffer.length !== receivedBuffer.length ||
        !crypto.timingSafeEqual(
          expectedBuffer,
          receivedBuffer
        )
      ) {
        return send(res, 400, {
          error: 'Payment signature could not be verified.'
        });
      }

      const payment = await razorpay.payments.fetch(paymentId);

      if (
        payment.order_id !== rpOrderId ||
        Number(payment.amount) !==
          Math.round(Number(order.total) * 100) ||
        payment.currency !== 'INR'
      ) {
        return send(res, 400, {
          error: 'Payment details do not match this order.'
        });
      }

      let paymentStatus;

      if (payment.status === 'captured') {
        paymentStatus = 'Paid';
      } else if (payment.status === 'authorized') {
        paymentStatus = 'Authorized - not yet captured';
      } else {
        return send(res, 400, {
          error: `Payment is not captured. Current status: ${payment.status}.`
        });
      }

      const updatedOrder = {
        ...order,
        paymentStatus,
        razorpayPaymentId: paymentId,
        paidAt:
          paymentStatus === 'Paid'
            ? new Date().toISOString()
            : null
      };

      await pool.query(
        'UPDATE orders SET data = $1::jsonb WHERE id = $2',
        [JSON.stringify(updatedOrder), orderId]
      );

      if (paymentStatus !== 'Paid') {
        return send(res, 202, {
          ok: false,
          paymentStatus,
          message: 'Payment is authorized but not captured yet.'
        });
      }

      return send(res, 200, {
        ok: true,
        order: updatedOrder
      });
    } catch (error) {
      console.error(
        'Payment verification error:',
        error.message
      );

      return send(res, 500, {
        error: 'Could not verify payment. Please contact support with your order ID.'
      });
    }
  }

  // CASH ON DELIVERY ORDERS - EXISTING ROUTE PRESERVED
  if (
    pathname === '/api/orders' &&
    req.method === 'POST'
  ) {
    const body = await parse(req);

    if (!validCustomer(body.customer)) {
      return send(res, 400, {
        error: 'Please complete your delivery details.'
      });
    }

    const method = String(
      body.paymentMethod || ''
    ).toLowerCase();

    if (
      ![
        'cod',
        'cash on delivery',
        'cash-on-delivery'
      ].includes(method)
    ) {
      return send(res, 400, {
        error: 'Online payment must be completed through the secure payment checkout.'
      });
    }

    try {
      const cart = await getVerifiedItems(body.items);

      const order = {
        id: makeOrderId(),
        createdAt: new Date().toISOString(),
        status: 'Pending',
        paymentMethod: 'Cash on Delivery',
        paymentStatus: 'COD',
        customer: body.customer,
        items: cart.items,
        total: cart.total
      };

      await saveOrder(order);

      return send(res, 201, { order });
    } catch (error) {
      return send(res, 400, {
        error: error.message || 'Could not create order.'
      });
    }
  }

  // CUSTOMER ORDER TRACKING
  if (
    pathname === '/api/track-order' &&
    req.method === 'GET'
  ) {
    const orderId = (
      url.searchParams.get('id') || ''
    ).trim();

    if (!/^HS-[A-Za-z0-9-]{1,40}$/i.test(orderId)) {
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
      status: order.status || 'Pending',
      paymentStatus: order.paymentStatus || 'Pending',
      courierName: order.courierName || '',
      trackingNumber: order.trackingNumber || '',
      trackingUrl: order.trackingUrl || ''
    });
  }

  // ADMIN LOGIN
  if (
    pathname === '/api/admin/login' &&
    req.method === 'POST'
  ) {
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

  // ADMIN LOGOUT
  if (
    pathname === '/api/admin/logout' &&
    req.method === 'POST'
  ) {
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

  // ADMIN PRODUCTS LIST
  if (
    pathname === '/api/admin/products' &&
    req.method === 'GET'
  ) {
    if (needsLogin(req, res)) return;

    const result = await pool.query(
      'SELECT data FROM products ORDER BY id'
    );

    return send(
      res,
      200,
      result.rows.map(row => row.data)
    );
  }

  // ADD OR EDIT PRODUCT
  if (
    pathname === '/api/admin/products' &&
    req.method === 'POST'
  ) {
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
       ON CONFLICT (id)
       DO UPDATE SET data = EXCLUDED.data`,
      [product.id, JSON.stringify(product)]
    );

    return send(res, 200, product);
  }

  // DELETE PRODUCT
  if (
    pathname.startsWith('/api/admin/products/') &&
    req.method === 'DELETE'
  ) {
    if (needsLogin(req, res)) return;

    const id = decodeURIComponent(
      pathname.split('/').pop()
    );

    await pool.query(
      'DELETE FROM products WHERE id = $1',
      [id]
    );

    return send(res, 200, { ok: true });
  }

  // UPDATE COURIER TRACKING DETAILS
  if (
    pathname.startsWith('/api/admin/orders/') &&
    pathname.endsWith('/courier') &&
    req.method === 'POST'
  ) {
    if (needsLogin(req, res)) return;

    const body = await parse(req);

    const id = decodeURIComponent(
      pathname.split('/').slice(-2, -1)[0]
    );

    const courierName = String(body.courierName || '').trim();
    const trackingNumber = String(body.trackingNumber || '').trim();
    const trackingUrl = String(body.trackingUrl || '').trim();

    if (courierName.length > 80 || trackingNumber.length > 100) {
      return send(res, 400, {
        error: 'Courier name or tracking number is too long.'
      });
    }

    if (trackingUrl) {
      try {
        const parsedUrl = new URL(trackingUrl);

        if (
          parsedUrl.protocol !== 'https:' ||
          !parsedUrl.hostname ||
          parsedUrl.username ||
          parsedUrl.password
        ) {
          throw new Error('Invalid URL');
        }
      } catch {
        return send(res, 400, {
          error: 'Please enter a valid HTTPS tracking link.'
        });
      }
    }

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
      courierName,
      trackingNumber,
      trackingUrl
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

  // UPDATE ORDER STATUS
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

  // ADMIN ORDERS LIST
  if (
    pathname === '/api/admin/orders' &&
    req.method === 'GET'
  ) {
    if (needsLogin(req, res)) return;

    const result = await pool.query(
      `SELECT data FROM orders
       ORDER BY data->>'createdAt' DESC`
    );

    return send(
      res,
      200,
      result.rows.map(row => row.data)
    );
  }

  // STATIC FILES
  const target = pathname === '/'
    ? path.join(root, 'index.html')
    : path.resolve(
        root,
        '.' + decodeURIComponent(pathname)
      );

  if (
    !target.startsWith(root + path.sep) &&
    target !== path.join(root, 'index.html')
  ) {
    res.writeHead(403);
    return res.end();
  }

  staticFile(res, target);
}

// START SERVER
async function start() {
  if (!process.env.DATABASE_URL) {
    throw new Error(
      'DATABASE_URL is missing in Render Environment.'
    );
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

    console.log(
      razorpay
        ? 'Razorpay TEST Mode configured.'
        : 'Razorpay TEST Mode not configured.'
    );
  });
}

start().catch(error => {
  console.error('Startup failed:', error);
  process.exit(1);
});
