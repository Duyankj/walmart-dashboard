const express = require('express');
const cors = require('cors');
const { BigQuery } = require('@google-cloud/bigquery');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname)); // 提供静态文件服务

// ========== 密码保护配置 ==========
const ACCESS_PASSWORD = process.env.ACCESS_PASSWORD || 'walmart2024';  // 可通过环境变量修改

// 验证密码API
app.post('/api/auth/login', (req, res) => {
  const { password } = req.body;
  if (password === ACCESS_PASSWORD) {
    res.json({ success: true, token: Buffer.from(ACCESS_PASSWORD).toString('base64') });
  } else {
    res.status(401).json({ success: false, error: '密码错误' });
  }
});

// API保护中间件
const authMiddleware = (req, res, next) => {
  // 登录接口和健康检查不需要验证
  if (req.path === '/api/auth/login' || req.path === '/health') {
    return next();
  }
  
  const token = req.headers['x-auth-token'];
  if (token && Buffer.from(token, 'base64').toString() === ACCESS_PASSWORD) {
    next();
  } else {
    res.status(401).json({ success: false, error: '请先登录' });
  }
};

// 对所有/api路由应用验证
app.use('/api', authMiddleware);

const bigquery = process.env.GOOGLE_CREDENTIALS 
  ? new BigQuery({ credentials: JSON.parse(process.env.GOOGLE_CREDENTIALS) })
  : new BigQuery({ keyFilename: './credentials.json' });
const DATASET = 'dv_supplier';

async function query(sql) {
  console.log('SQL:', sql.substring(0, 400));
  try {
    const [rows] = await bigquery.query(sql);
    return rows;
  } catch (err) {
    console.error('Query error:', err.message);
    throw err;
  }
}

// 构建时间筛选条件
function buildPeriodFilter(timeDimension, period, tableAlias = 's') {
  if (!period || !timeDimension) return '';
  const col = `${tableAlias}.wm_yr_wk_nbr`;
  switch (timeDimension) {
    case 'year':
      return `AND FLOOR(${col} / 100) = ${period}`;
    case 'quarter':
      const [qYear, qNum] = period.split('-Q');
      return `AND FLOOR(${col} / 100) = ${qYear} AND CAST(CEIL((MOD(${col}, 100)) / 13.0) AS INT64) = ${qNum}`;
    case 'month':
      const [mYear, mMonth] = period.split('-');
      return `AND FLOOR(${col} / 100) = ${mYear} AND LEAST(CAST(CEIL((MOD(${col}, 100)) / 4.33) AS INT64), 12) = ${parseInt(mMonth)}`;
    case 'week':
      return `AND ${col} = ${period}`;
    default:
      return '';
  }
}

// ========== 销售汇总 ==========
app.get('/api/sales/summary', async (req, res) => {
  try {
    const sql = `
      SELECT 
        SUM(ty_sales_amt) as total_sales,
        SUM(ly_sales_amt) as ly_total_sales,
        SUM(ty_qty) as total_quantity,
        SUM(ly_qty) as ly_total_quantity,
        COUNT(DISTINCT wm_item_nbr) as item_count,
        COUNT(DISTINCT store_nbr) as store_count
      FROM \`${DATASET}.store_sales\`
      WHERE geo_region_cd = 'US'
    `;
    const data = await query(sql);
    res.json({ success: true, data: data[0] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ========== 销售数据 - 支持多时间维度 ==========
app.get('/api/sales', async (req, res) => {
  try {
    const { timeDimension = 'week' } = req.query;
    let sql;
    switch (timeDimension) {
      case 'year':
        sql = `SELECT CAST(FLOOR(wm_yr_wk_nbr / 100) AS INT64) as period,
               SUM(ty_sales_amt) as ty_sales, SUM(ly_sales_amt) as ly_sales,
               SUM(ty_qty) as ty_qty, SUM(ly_qty) as ly_qty
               FROM \`${DATASET}.store_sales\` WHERE geo_region_cd = 'US'
               GROUP BY period ORDER BY period DESC LIMIT 10`;
        break;
      case 'quarter':
        sql = `SELECT CONCAT(CAST(FLOOR(wm_yr_wk_nbr / 100) AS STRING), '-Q', 
                      CAST(CAST(CEIL((MOD(wm_yr_wk_nbr, 100)) / 13.0) AS INT64) AS STRING)) as period,
               FLOOR(wm_yr_wk_nbr / 100) as yr, CAST(CEIL((MOD(wm_yr_wk_nbr, 100)) / 13.0) AS INT64) as qtr,
               SUM(ty_sales_amt) as ty_sales, SUM(ly_sales_amt) as ly_sales,
               SUM(ty_qty) as ty_qty, SUM(ly_qty) as ly_qty
               FROM \`${DATASET}.store_sales\` WHERE geo_region_cd = 'US'
               GROUP BY period, yr, qtr ORDER BY yr DESC, qtr DESC LIMIT 20`;
        break;
      case 'month':
        sql = `SELECT CONCAT(CAST(FLOOR(wm_yr_wk_nbr / 100) AS STRING), '-', 
                      LPAD(CAST(LEAST(CAST(CEIL((MOD(wm_yr_wk_nbr, 100)) / 4.33) AS INT64), 12) AS STRING), 2, '0')) as period,
               FLOOR(wm_yr_wk_nbr / 100) as yr, LEAST(CAST(CEIL((MOD(wm_yr_wk_nbr, 100)) / 4.33) AS INT64), 12) as mth,
               SUM(ty_sales_amt) as ty_sales, SUM(ly_sales_amt) as ly_sales,
               SUM(ty_qty) as ty_qty, SUM(ly_qty) as ly_qty
               FROM \`${DATASET}.store_sales\` WHERE geo_region_cd = 'US'
               GROUP BY period, yr, mth ORDER BY yr DESC, mth DESC LIMIT 24`;
        break;
      default:
        sql = `SELECT wm_yr_wk_nbr as period, SUM(ty_sales_amt) as ty_sales, SUM(ly_sales_amt) as ly_sales,
               SUM(ty_qty) as ty_qty, SUM(ly_qty) as ly_qty
               FROM \`${DATASET}.store_sales\` WHERE geo_region_cd = 'US'
               GROUP BY wm_yr_wk_nbr ORDER BY period DESC LIMIT 52`;
    }
    const data = await query(sql);
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ========== TOP20 产品销售排行榜 ==========
app.get('/api/sales/top20', async (req, res) => {
  try {
    const { timeDimension = 'week', period = '' } = req.query;
    const periodFilter = buildPeriodFilter(timeDimension, period, 's');
    const sql = `
      SELECT s.wm_item_nbr, MAX(i.item_name) as item_name,
             MAX(i.omni_dept_desc) as department,
             SUM(s.ty_sales_amt) as ty_sales, SUM(s.ly_sales_amt) as ly_sales,
             SUM(s.ty_qty) as ty_qty, SUM(s.ly_qty) as ly_qty,
             SAFE_DIVIDE(SUM(s.ty_sales_amt) - SUM(s.ly_sales_amt), NULLIF(SUM(s.ly_sales_amt), 0)) * 100 as yoy_growth
      FROM \`${DATASET}.store_sales\` s
      LEFT JOIN \`${DATASET}.item_dim\` i ON s.wm_item_nbr = i.wm_item_nbr AND i.geo_region_cd = 'US'
      WHERE s.geo_region_cd = 'US' ${periodFilter}
      GROUP BY s.wm_item_nbr ORDER BY ty_sales DESC LIMIT 20
    `;
    const data = await query(sql);
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ========== 获取时间周期列表 ==========
app.get('/api/periods', async (req, res) => {
  try {
    const { timeDimension = 'week' } = req.query;
    let sql;
    switch (timeDimension) {
      case 'year':
        sql = `SELECT DISTINCT CAST(FLOOR(wm_yr_wk_nbr / 100) AS INT64) as period 
               FROM \`${DATASET}.store_sales\` WHERE geo_region_cd = 'US' ORDER BY period DESC`;
        break;
      case 'quarter':
        sql = `SELECT DISTINCT CONCAT(CAST(FLOOR(wm_yr_wk_nbr / 100) AS STRING), '-Q', 
                      CAST(CAST(CEIL((MOD(wm_yr_wk_nbr, 100)) / 13.0) AS INT64) AS STRING)) as period
               FROM \`${DATASET}.store_sales\` WHERE geo_region_cd = 'US' ORDER BY period DESC`;
        break;
      case 'month':
        sql = `SELECT DISTINCT CONCAT(CAST(FLOOR(wm_yr_wk_nbr / 100) AS STRING), '-', 
                      LPAD(CAST(LEAST(CAST(CEIL((MOD(wm_yr_wk_nbr, 100)) / 4.33) AS INT64), 12) AS STRING), 2, '0')) as period
               FROM \`${DATASET}.store_sales\` WHERE geo_region_cd = 'US' ORDER BY period DESC`;
        break;
      default:
        sql = `SELECT DISTINCT wm_yr_wk_nbr as period FROM \`${DATASET}.store_sales\` 
               WHERE geo_region_cd = 'US' ORDER BY period DESC LIMIT 104`;
    }
    const data = await query(sql);
    res.json({ success: true, data: data.map(d => d.period) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ========== 层级数据 - 从 item_dim 表获取 ==========

// 获取部门列表
app.get('/api/hierarchy/departments', async (req, res) => {
  try {
    const sql = `
      SELECT DISTINCT omni_dept_desc as name 
      FROM \`${DATASET}.item_dim\`
      WHERE geo_region_cd = 'US' AND omni_dept_desc IS NOT NULL 
      ORDER BY name
    `;
    const data = await query(sql);
    res.json({ success: true, data: data.map(d => ({ id: d.name, name: d.name })) });
  } catch (err) {
    console.error('Departments error:', err);
    res.json({ success: true, data: [] });
  }
});

// 获取大类列表
app.get('/api/hierarchy/categories', async (req, res) => {
  try {
    const { department } = req.query;
    let where = "geo_region_cd = 'US' AND omni_catg_desc IS NOT NULL";
    if (department && department !== 'all') {
      where += ` AND omni_dept_desc = '${department.replace(/'/g, "''")}'`;
    }
    const sql = `
      SELECT DISTINCT omni_catg_desc as name 
      FROM \`${DATASET}.item_dim\`
      WHERE ${where}
      ORDER BY name
    `;
    const data = await query(sql);
    res.json({ success: true, data: data.map(d => ({ id: d.name, name: d.name })) });
  } catch (err) {
    console.error('Categories error:', err);
    res.json({ success: true, data: [] });
  }
});

// 获取小类列表
app.get('/api/hierarchy/subcategories', async (req, res) => {
  try {
    const { department, category } = req.query;
    let where = "geo_region_cd = 'US' AND omni_subcatg_desc IS NOT NULL";
    if (department && department !== 'all') {
      where += ` AND omni_dept_desc = '${department.replace(/'/g, "''")}'`;
    }
    if (category && category !== 'all') {
      where += ` AND omni_catg_desc = '${category.replace(/'/g, "''")}'`;
    }
    const sql = `
      SELECT DISTINCT omni_subcatg_desc as name 
      FROM \`${DATASET}.item_dim\`
      WHERE ${where}
      ORDER BY name
    `;
    const data = await query(sql);
    res.json({ success: true, data: data.map(d => ({ id: d.name, name: d.name })) });
  } catch (err) {
    console.error('Subcategories error:', err);
    res.json({ success: true, data: [] });
  }
});

// ========== 部门汇总 ==========
app.get('/api/sales/by-department', async (req, res) => {
  try {
    const { timeDimension = '', period = '' } = req.query;
    const periodFilter = buildPeriodFilter(timeDimension, period, 's');
    const sql = `
      SELECT 
        i.omni_dept_desc as department,
        i.omni_dept_desc as dept_id,
        SUM(s.ty_sales_amt) as ty_sales, 
        SUM(s.ly_sales_amt) as ly_sales,
        SUM(s.ty_qty) as ty_qty, 
        COUNT(DISTINCT s.wm_item_nbr) as item_count
      FROM \`${DATASET}.store_sales\` s
      JOIN \`${DATASET}.item_dim\` i ON s.wm_item_nbr = i.wm_item_nbr AND i.geo_region_cd = 'US'
      WHERE s.geo_region_cd = 'US' ${periodFilter}
      GROUP BY i.omni_dept_desc
      ORDER BY ty_sales DESC
    `;
    const data = await query(sql);
    res.json({ success: true, data });
  } catch (err) {
    console.error('By department error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ========== 商品明细 ==========
app.get('/api/sales/products', async (req, res) => {
  try {
    const { department = '', category = '', subcategory = '', timeDimension = '', period = '' } = req.query;
    const periodFilter = buildPeriodFilter(timeDimension, period, 's');
    
    let where = "s.geo_region_cd = 'US'";
    if (department && department !== 'all') {
      where += ` AND i.omni_dept_desc = '${department.replace(/'/g, "''")}'`;
    }
    if (category && category !== 'all') {
      where += ` AND i.omni_catg_desc = '${category.replace(/'/g, "''")}'`;
    }
    if (subcategory && subcategory !== 'all') {
      where += ` AND i.omni_subcatg_desc = '${subcategory.replace(/'/g, "''")}'`;
    }

    const sql = `
      SELECT 
        s.wm_item_nbr,
        MAX(i.item_name) as item_name,
        MAX(i.omni_dept_desc) as department,
        MAX(i.omni_catg_desc) as category,
        MAX(i.omni_subcatg_desc) as subcategory,
        SUM(s.ty_sales_amt) as ty_sales, 
        SUM(s.ly_sales_amt) as ly_sales,
        SUM(s.ty_qty) as ty_qty, 
        SUM(s.ly_qty) as ly_qty,
        SAFE_DIVIDE(SUM(s.ty_sales_amt) - SUM(s.ly_sales_amt), NULLIF(SUM(s.ly_sales_amt), 0)) * 100 as yoy_growth
      FROM \`${DATASET}.store_sales\` s
      JOIN \`${DATASET}.item_dim\` i ON s.wm_item_nbr = i.wm_item_nbr AND i.geo_region_cd = 'US'
      WHERE ${where} ${periodFilter}
      GROUP BY s.wm_item_nbr
      ORDER BY ty_sales DESC 
      LIMIT 100
    `;
    
    console.log('Products filters:', { department, category, subcategory, timeDimension, period });
    const data = await query(sql);
    res.json({ success: true, data });
  } catch (err) {
    console.error('Products error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ========== 库存汇总 ==========
app.get('/api/inventory/summary', async (req, res) => {
  try {
    const sql = `
      SELECT 
        SUM(ty_on_hand_qty) as total_on_hand, 
        SUM(ty_on_hand_rtl_amt) as inventory_value,
        SUM(ty_in_trnst_qty) as total_in_transit, 
        SUM(ty_on_order_qty) as total_on_order,
        COUNT(DISTINCT wm_item_nbr) as item_count
      FROM \`${DATASET}.store_invt\` 
      WHERE geo_region_cd = 'US'
        AND bus_dt = (SELECT MAX(bus_dt) FROM \`${DATASET}.store_invt\` WHERE geo_region_cd = 'US')
    `;
    const data = await query(sql);
    res.json({ success: true, data: data[0] });
  } catch (err) {
    console.error('Inventory summary error:', err);
    res.json({ success: true, data: {} });
  }
});

// ========== 库存列表 ==========
app.get('/api/inventory', async (req, res) => {
  try {
    const sql = `
      SELECT 
        inv.wm_item_nbr, 
        i.item_name, 
        i.omni_dept_desc as department, 
        i.omni_catg_desc as category,
        SUM(inv.ty_on_hand_qty) as on_hand_qty, 
        SUM(inv.ty_in_trnst_qty) as in_transit_qty,
        SUM(inv.ty_on_order_qty) as on_order_qty
      FROM \`${DATASET}.store_invt\` inv
      LEFT JOIN \`${DATASET}.item_dim\` i ON inv.wm_item_nbr = i.wm_item_nbr AND i.geo_region_cd = 'US'
      WHERE inv.geo_region_cd = 'US'
        AND inv.bus_dt = (SELECT MAX(bus_dt) FROM \`${DATASET}.store_invt\` WHERE geo_region_cd = 'US')
      GROUP BY 1, 2, 3, 4 
      ORDER BY on_hand_qty DESC 
      LIMIT 100
    `;
    const data = await query(sql);
    res.json({ success: true, data });
  } catch (err) {
    console.error('Inventory error:', err);
    res.json({ success: true, data: [] });
  }
});

// ========== 订单统计 ==========
app.get('/api/orders/stats', async (req, res) => {
  try {
    const sql = `
      SELECT 
        PO_STATUS_DESC as status, 
        COUNT(DISTINCT PO_NBR) as order_count,
        SUM(ORDER_EACH_QTY) as total_quantity 
      FROM \`${DATASET}.oms_po_details\`
      WHERE GEO_REGION_CD = 'US' 
      GROUP BY 1 
      ORDER BY order_count DESC
    `;
    const data = await query(sql);
    res.json({ success: true, data });
  } catch (err) {
    console.error('Orders stats error:', err);
    res.json({ success: true, data: [] });
  }
});

// 健康检查
app.get('/health', (req, res) => res.json({ status: 'ok' }));

// 根路由重定向到dashboard
app.get('/', (req, res) => res.redirect('/dashboard.html'));

const PORT = process.env.PORT || 3001;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ Server running on http://0.0.0.0:${PORT}`);
  console.log(`📱 局域网访问: http://192.168.1.110:${PORT}`);
  console.log(`🌐 本地访问: http://localhost:${PORT}`);
  console.log('📊 Tables used:');
  console.log('   - store_sales (销售数据)');
  console.log('   - item_dim (商品维度)');
  console.log('   - store_invt (库存数据)');
  console.log('   - oms_po_details (订单数据)');
});
