/**
 * Database adapter — supports two backends:
 *   1. Supabase / PostgreSQL (cloud) — when DATABASE_URL is set
 *   2. sql.js (local file) — fallback for local development
 */

const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');

const DB_PATH = path.join(__dirname, 'data', 'portfolio.db');

let db = null;
let pool = null;
let isSupabase = false;

// ── Convert ? placeholders to $1,$2 for PostgreSQL ─────────────
// Also convert SQLite-specific syntax to PostgreSQL equivalents

function toPg(sql, params) {
  let converted = sql;

  // Convert SQLite datetime function to PostgreSQL equivalents
  converted = converted.replace(/datetime\('now'\)/gi, 'NOW()');
  converted = converted.replace(/datetime\('now',\s*'-7 days'\)/gi, 'NOW() - INTERVAL \'7 days\'');
  converted = converted.replace(/datetime\('now',\s*'-30 days'\)/gi, 'NOW() - INTERVAL \'30 days\'');
  converted = converted.replace(/DATE\(datetime\('now'\)\)/gi, 'DATE(NOW())');
  converted = converted.replace(/DATE\('now'\)/gi, 'DATE(NOW())');

  // Convert INSERT OR IGNORE to ON CONFLICT DO NOTHING
  converted = converted.replace(/INSERT OR IGNORE INTO/gi, 'INSERT INTO');
  if (/INSERT INTO/i.test(sql) && /OR IGNORE/i.test(sql)) {
    // Add ON CONFLICT DO NOTHING if not already present
    if (!/ON CONFLICT/i.test(converted)) {
      converted = converted.replace(/;\s*$/, ' ON CONFLICT DO NOTHING;');
      if (!converted.endsWith(';')) converted += ' ON CONFLICT DO NOTHING';
    }
  }

  // Replace ? placeholders with $1, $2, etc.
  let i = 0;
  converted = converted.replace(/\?/g, () => `$${++i}`);

  return { sql: converted, params };
}

// Convert SQLite last_insert_rowid() result to PostgreSQL
function getInsertedId(result, sql) {
  if (result && result.rows && result.rows.length > 0 && result.rows[0].id) {
    return { id: result.rows[0].id };
  }
  return null;
}

// ── PostgreSQL helpers ─────────────────────────────────────────

async function pgRun(sql, params = []) {
  const { sql: pgSql, params: pgParams } = toPg(sql, params);
  const client = await pool.connect();
  try {
    // For INSERT statements, append RETURNING id to get the inserted ID
    const isInsert = /^\s*INSERT\s/i.test(pgSql);
    if (isInsert && !/RETURNING/i.test(pgSql)) {
      const result = await client.query(pgSql + ' RETURNING id', pgParams);
      return result.rows[0] || null;
    }
    return await client.query(pgSql, pgParams);
  } finally { client.release(); }
}

async function pgGet(sql, params = []) {
  const { sql: pgSql, params: pgParams } = toPg(sql, params);
  const client = await pool.connect();
  try {
    // Handle SQLite last_insert_rowid() — return empty (ID comes from pgRun RETURNING id)
    if (/last_insert_rowid\(\)/i.test(pgSql)) {
      return null;
    }
    const result = await client.query(pgSql, pgParams);
    return result.rows[0] || null;
  } finally { client.release(); }
}

async function pgAll(sql, params = []) {
  const { sql: pgSql, params: pgParams } = toPg(sql, params);
  const client = await pool.connect();
  try {
    const result = await client.query(pgSql, pgParams);
    return result.rows || [];
  } finally { client.release(); }
}

// ── sql.js helpers (local) ────────────────────────────────────

function localRun(sql, params = []) {
  const safe = params.map(p => (p === undefined ? null : p));
  db.run(sql, safe);
  saveDb();
  // Return last insert rowid for INSERT statements
  if (/^\s*INSERT\s/i.test(sql)) {
    const result = db.exec('SELECT last_insert_rowid() as id');
    if (result.length && result[0].values.length) {
      return { id: result[0].values[0][0] };
    }
  }
  return null;
}

function localGet(sql, params = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  if (stmt.step()) { const row = stmt.getAsObject(); stmt.free(); return row; }
  stmt.free();
  return null;
}

function localAll(sql, params = []) {
  const results = [];
  const stmt = db.prepare(sql);
  stmt.bind(params);
  while (stmt.step()) { results.push(stmt.getAsObject()); }
  stmt.free();
  return results;
}

function saveDb() {
  try {
    const data = db.export();
    const buffer = Buffer.from(data);
    if (!fs.existsSync(path.join(__dirname, 'data'))) {
      fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
    }
    fs.writeFileSync(DB_PATH, buffer);
  } catch (err) {
    console.error('Error saving database:', err);
  }
}

// ── Public API ────────────────────────────────────────────────

async function dbRun(sql, params = []) {
  if (isSupabase) return pgRun(sql, params);
  return localRun(sql, params);
}

async function dbGet(sql, params = []) {
  if (isSupabase) return pgGet(sql, params);
  return localGet(sql, params);
}

async function dbAll(sql, params = []) {
  if (isSupabase) return pgAll(sql, params);
  return localAll(sql, params);
}

function getDbSave() { return saveDb; }

// ── CREATE TABLE SQL (single statement) ───────────────────────

const CREATE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS users (id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, password TEXT NOT NULL, role TEXT DEFAULT 'admin', created_at TIMESTAMPTZ DEFAULT NOW());
CREATE TABLE IF NOT EXISTS sections (id SERIAL PRIMARY KEY, section_key TEXT UNIQUE NOT NULL, title TEXT, subtitle TEXT, content TEXT, image_url TEXT, is_visible INTEGER DEFAULT 1, sort_order INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
CREATE TABLE IF NOT EXISTS projects (id SERIAL PRIMARY KEY, title TEXT NOT NULL, description TEXT, technologies TEXT, image_url TEXT, project_url TEXT, is_featured INTEGER DEFAULT 0, is_visible INTEGER DEFAULT 1, sort_order INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
CREATE TABLE IF NOT EXISTS skills (id SERIAL PRIMARY KEY, name TEXT NOT NULL, category TEXT DEFAULT 'technical', proficiency INTEGER DEFAULT 50, icon TEXT, is_visible INTEGER DEFAULT 1, sort_order INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
CREATE TABLE IF NOT EXISTS services (id SERIAL PRIMARY KEY, title TEXT NOT NULL, description TEXT, icon TEXT, is_visible INTEGER DEFAULT 1, sort_order INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
CREATE TABLE IF NOT EXISTS testimonials (id SERIAL PRIMARY KEY, client_name TEXT NOT NULL, client_title TEXT, client_image TEXT, content TEXT, rating INTEGER DEFAULT 5, is_visible INTEGER DEFAULT 1, sort_order INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
CREATE TABLE IF NOT EXISTS contacts (id SERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT, subject TEXT, message TEXT NOT NULL, is_read INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW());
CREATE TABLE IF NOT EXISTS style_settings (id SERIAL PRIMARY KEY, setting_key TEXT UNIQUE NOT NULL, setting_value TEXT, setting_type TEXT DEFAULT 'color', category TEXT DEFAULT 'colors', created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
CREATE TABLE IF NOT EXISTS site_config (id SERIAL PRIMARY KEY, config_key TEXT UNIQUE NOT NULL, config_value TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
CREATE TABLE IF NOT EXISTS analytics (id SERIAL PRIMARY KEY, event_type TEXT NOT NULL, page_url TEXT, ip_address TEXT, user_agent TEXT, created_at TIMESTAMPTZ DEFAULT NOW());
`;

// ── Seed data from local SQLite (your actual data) ────────────

const SEED_EDUCATION = JSON.stringify([
  { title: 'Bachelor of Arts (Education) in Islamic Studies', institution: 'University of Ilorin', description: 'Studied Islamic Studies Education with a focus on Islamic scholarship, educational methodology, teaching practices, and the effective transmission of Islamic knowledge. Developed a strong foundation in Islamic sciences alongside modern approaches to education.' },
  { title: "I'dādiyyah & Thānawiyyah Certificates", institution: "Dārul-'Ulūm Isalekoto", description: "Completed structured studies in Islamic sciences and Arabic language at both the I'dādiyyah and Thānawiyyah levels, developing a foundation in Arabic, Islamic jurisprudence, theology, and classical Islamic disciplines." },
  { title: "Qur'anic Memorization & Tajwid", institution: "Dārul-'Ulūm Isalekoto", description: "Completed Qur'anic memorization alongside structured Tajwid training — mastering the rules of recitation, articulation points, and the qualities of letters — building a strong foundation in accurate recitation with continued review to preserve it." },
  { title: 'Desktop Publishing & Programming', institution: 'Self-taught', description: 'Developed practical skills in desktop publishing — layout design, typography, and print-ready document production — alongside programming and modern web technologies through self-directed study, applied to creating educational materials and digital platforms.' }
]);

const SEED_COMPETENCIES = JSON.stringify([
  { name: 'Islamic Studies', icon: 'mosque' },
  { name: "Qur'anic Memorization", icon: 'menu_book' },
  { name: 'Tajwid', icon: 'record_voice_over' },
  { name: 'Arabic Language', icon: 'translate' },
  { name: 'EdTech', icon: 'school' },
  { name: 'UI/UX Design', icon: 'design_services' },
  { name: 'Digital Learning', icon: 'devices' }
]);

const SEED_HERO_BADGES = JSON.stringify([
  { icon: 'school', title: 'Educator', subtitle: 'Islamic Studies', pos: '-right-6 top-12' },
  { icon: 'code', title: 'Developer', subtitle: 'Web Design', pos: '-left-6 bottom-24' },
  { icon: 'translate', title: 'Arabic', subtitle: 'Language Specialist', pos: '-right-2 bottom-4' },
  { icon: 'school', title: "Qur'an Instructor", subtitle: 'Tahfeez with Tajweed', pos: '-right-6 top-44' }
]);

// ── Initialization ─────────────────────────────────────────────

async function initDatabase() {
  const databaseUrl = process.env.DATABASE_URL;

  if (databaseUrl) {
    // ── Supabase / PostgreSQL mode ──
    const { Pool } = require('pg');
    pool = new Pool({
      connectionString: databaseUrl,
      ssl: { rejectUnauthorized: false },
      max: 3,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 15000
    });

    // Test connection
    const client = await pool.connect();
    try {
      await client.query('SELECT 1');
      console.log('✅ Connected to PostgreSQL');
    } finally {
      client.release();
    }

    isSupabase = true;

    // Create all tables in one go
    await pool.query(CREATE_TABLES_SQL);
    console.log('✅ Tables ready');

    const bcrypt = require('bcryptjs');
    const c = await pool.connect();
    try {
      // Seed admin
      const hash = bcrypt.hashSync('admin123', 10);
      await c.query("INSERT INTO users (username, password, role) VALUES ($1, $2, $3) ON CONFLICT (username) DO NOTHING", ['admin', hash, 'admin']);

      // ── Sections (upsert by section_key) ──
      const sections = [
        ['hero', 'Bridging Islamic Scholarship, Arabic Excellence, and Modern Educational Innovation.', 'I am an Islamic educator, Arabic language specialist, curriculum developer, and web designer dedicated to building educational experiences that preserve authentic Islamic tradition while embracing modern technology.', '', '', 1],
        ['about', 'About Me', '', "I am Sulyman Abdulrafiu Kehinde, an Islamic educator, Qur'anic memorization and Tajwid instructor, Arabic language specialist, curriculum developer, web designer, and educational technology enthusiast. My mission is to help educational institutions provide high-quality Islamic education through innovative teaching methods, modern curriculum design, and technology.", '', 2],
        ['education', 'Education', 'Academic Foundation', '', '', 3],
        ['skills', 'Areas of Expertise', 'Bridging Traditional Islamic Sciences with Modern Digital Innovation', '', '', 4],
        ['projects', 'Featured Projects', 'A synthesis of academic rigor and creative digital mastery', '', '', 5],
        ['philosophy', 'Teaching Philosophy', '', "\"My teaching philosophy combines authentic Islamic scholarship with engaging modern instructional methods. I believe education should nurture knowledge, character, leadership, and lifelong learning while remaining rooted in the Qur'an and Sunnah.\"", '', 6],
        ['services', 'Services', 'Comprehensive Solutions for Educational Excellence', '', '', 7],
        ['experience', 'Experience', 'Professional Journey', '', '', 8],
        ['testimonials', 'Testimonials', 'What Others Say', '', '', 9],
        ['contact', 'Contact', "Let's Connect", '', '', 10]
      ];
      for (const s of sections) {
        await c.query(`INSERT INTO sections (section_key, title, subtitle, content, image_url, sort_order) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (section_key) DO UPDATE SET title=EXCLUDED.title, subtitle=EXCLUDED.subtitle, content=EXCLUDED.content, image_url=EXCLUDED.image_url, sort_order=EXCLUDED.sort_order, updated_at=NOW()`, s);
      }

      // ── Projects (clear & re-insert) ──
      await c.query('DELETE FROM projects');
      const projects = [
        ['Al Mustafa Academy Website', 'Designed and developed a modern website for an Islamic academy featuring admissions, curriculum, branding, Arabic content, and a professional user experience.', 'React,Node.js,Tailwind CSS,Responsive Design', 'https://images.unsplash.com/photo-1542744173-8e7e53415bb0?w=800', 'al-mustafa-academy-chi.vercel.app', 1, 1],
        ['Proherbal Medicine.', "A modern, responsive e-commerce website for Husayn ProHerbal Medicine, designed to showcase herbal products, promote natural wellness, and provide customers with a simple and accessible online shopping experience.", 'React · Next.js · TypeScript · Tailwind CSS · Supabase · Vercel', 'https://images.unsplash.com/photo-1544947950-fa07a98d237f?w=800', 'proherbal-medicine.vercel.app', 2, 1],
        ['Islamic Curriculum Development', "Designed structured educational content for Islamic schools integrating Qur'anic studies, Arabic language, character development, and modern educational standards.", 'Instructional Design,Pedagogy,Curriculum Planning', 'https://images.unsplash.com/photo-1503676260728-1c00da094a0b?w=800', '', 3, 1],
        ['Arabic Educational Resources', 'Produced educational materials covering Arabic grammar, morphology, classroom resources, and student learning guides.', 'Content Development,Arabic Language,Education', 'https://images.unsplash.com/photo-1481627834876-b7833e8f5570?w=800', '', 4, 1]
      ];
      for (const p of projects) {
        await c.query(`INSERT INTO projects (title, description, technologies, image_url, project_url, sort_order, is_featured) VALUES ($1,$2,$3,$4,$5,$6,$7)`, p);
      }

      // ── Skills (clear & re-insert) ──
      await c.query('DELETE FROM skills');
      const skills = [
        ['HTML/CSS', 'technical', 95, 'code', 1], ['JavaScript/TypeScript', 'technical', 85, 'code', 2],
        ['React/Next.js', 'technical', 80, 'code', 3], ['Tailwind CSS', 'technical', 90, 'code', 4],
        ['Node.js', 'technical', 70, 'code', 5], ['Figma', 'technical', 85, 'design_services', 6],
        ['Git', 'technical', 80, 'code', 7], ['Responsive Design', 'technical', 90, 'devices', 8],
        ["Qur'anic Memorization", 'islamic', 95, 'menu_book', 1], ['Tajwid', 'islamic', 90, 'menu_book', 2],
        ['Arabic Grammar (Nahw)', 'islamic', 90, 'menu_book', 3], ['Arabic Morphology (Sarf)', 'islamic', 85, 'menu_book', 4],
        ['Islamic Jurisprudence', 'islamic', 80, 'menu_book', 5],
        ['Student Mentorship', 'islamic', 90, 'people', 8],
        ['Rhetoric', 'islamic', 85, 'menu_book', 9],
        ['Arabic Literature', 'islamic', 85, 'menu_book', 10],
        ['Mantiq (logic)', 'islamic', 85, 'menu_book', 11],
        ['Qaw\u0101\u02bci\u0301d Fiqhiyyah (Islamic Legal Maxims)', 'islamic', 85, 'menu_book', 12],
        ['U\u1e63\u016bu-l-Fiqh (Principles of Islamic Jurisprudence)', 'islamic', 85, 'menu_book', 13],
        ['Firaq (Islamic Sects and Schools of Thought)', 'islamic', 85, 'menu_book', 14],
        ['T\u0101r\u012bkhu-t-Tashr\u012b\u02b7 (History of Islamic Legislation)', 'islamic', 85, 'menu_book', 15],
        ['S\u012brah (Prophetic Biography)', 'islamic', 85, 'menu_book', 16],
        ['And other related disciplines', 'islamic', 85, 'menu_book', 17]
      ];
      for (const s of skills) {
        await c.query(`INSERT INTO skills (name, category, proficiency, icon, sort_order) VALUES ($1,$2,$3,$4,$5)`, s);
      }

      // ── Services (clear & re-insert) ──
      await c.query('DELETE FROM services');
      const services = [
        ['Website Design', 'Modern, responsive websites tailored for educational and academic institutions.', 'language', 1],
        ['Islamic School Branding', 'Creating cohesive visual identities that reflect academic excellence and tradition.', 'school', 2],
        ['Curriculum Development', 'Structuring educational materials for clarity, engagement, and effective learning.', 'library_books', 3],
        ['Arabic Language Instruction', 'Expert guidance in Arabic language sciences and traditional texts.', 'translate', 4],
        ['Islamic Studies Teaching', "Comprehensive instruction in Islamic sciences and Qur'anic studies.", 'mosque', 5],
        ['Educational Consulting', 'Strategic guidance for educational institutions seeking innovation.', 'psychology', 6],
        ['Digital Content Creation', 'Producing engaging digital learning materials and resources.', 'devices', 7],
        ['Academic Resource Development', 'Creating comprehensive academic materials and study guides.', 'auto_stories', 8]
      ];
      for (const s of services) {
        await c.query(`INSERT INTO services (title, description, icon, sort_order) VALUES ($1,$2,$3,$4)`, s);
      }

      // ── Testimonials (clear & re-insert) ──
      await c.query('DELETE FROM testimonials');
      const testimonials = [
        ['Dr. Amina Rahman', 'Director, Al Mustafa Academy', 'https://images.unsplash.com/photo-1494790108377-be9c29b29330?w=150', 'Professional, knowledgeable, and dedicated to educational excellence. The digital presence created for our academy perfectly balances tradition with modern accessibility.', 5],
        ['Shaykh Tariq Mahmud', 'Head of Arabic Studies', 'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=150', 'Outstanding Arabic instructor and curriculum developer. The structuring of the Arabic Sarf materials was transformative for our students.', 5],
        ['Malik Abdullahi', 'School Administrator', 'https://images.unsplash.com/photo-1472099645785-5658abf4ff4e?w=150', 'Excellent web designer with a deep understanding of Islamic education. Highly recommended for any educational institution.', 5]
      ];
      for (const t of testimonials) {
        await c.query(`INSERT INTO testimonials (client_name, client_title, client_image, content, rating) VALUES ($1,$2,$3,$4,$5)`, t);
      }

      // ── Style settings (upsert by setting_key) ──
      const styles = [
        ['primary_color', '#3C1B69', 'color', 'colors'], ['primary_dark', '#2A1350', 'color', 'colors'],
        ['gold_color', '#C9A96E', 'color', 'colors'], ['gold_dark', '#B8963F', 'color', 'colors'],
        ['background_color', '#3C1B69', 'color', 'colors'], ['card_color', '#FFFFFF', 'color', 'colors'],
        ['text_color', '#11071F', 'color', 'colors'], ['hero_title_color', '#FFFFFF', 'color', 'colors'],
        ['hero_accent_color', '#C9A96E', 'color', 'colors'], ['accent_color', '#F5EDE3', 'color', 'colors'],
        ['heading_font', 'Playfair Display', 'font', 'typography'], ['body_font', 'Inter', 'font', 'typography'],
        ['base_font_size', '16', 'number', 'typography'], ['container_width', '1200', 'number', 'layout'],
        ['section_padding', '120', 'number', 'layout'], ['card_border_radius', '12', 'number', 'layout'],
        ['enable_animations', 'true', 'boolean', 'animations'], ['animation_speed', '0.3', 'number', 'animations'],
        ['dark_mode', 'false', 'boolean', 'theme'], ['language', 'en', 'string', 'language']
      ];
      for (const s of styles) {
        await c.query(`INSERT INTO style_settings (setting_key, setting_value, setting_type, category) VALUES ($1,$2,$3,$4) ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value, updated_at=NOW()`, s);
      }

      // ── Site config (upsert by config_key — your actual local data) ──
      const configs = [
        ['site_title', 'Sulyman Abdulrafiu Kehinde - Portfolio'],
        ['site_description', 'Islamic educator, Arabic language specialist, curriculum developer, and web designer'],
        ['contact_email', 'sulymanabdulrafiukehinde@gmail.com'],
        ['phone_number', ''],
        ['location', 'London, UK'],
        ['linkedin_url', ''],
        ['github_url', ''],
        ['cv_file_path', '/files/cv.pdf'],
        ['hero_badge', 'Educator & Designer'],
        ['hero_title', 'Bridging Islamic Scholarship, Arabic Learning, and Modern Educational Technology'],
        ['hero_title_accent', 'Modern Educational Technology'],
        ['hero_typing', 'Combining the depth of Islamic tradition with thoughtful digital solutions.'],
        ['btn_projects', 'View Projects'],
        ['btn_cv', 'Download CV'],
        ['stat_experience', '5 Years Experience'],
        ['stat_islamic', 'Islamic Sciences'],
        ['about_section_title', 'Who I Am'],
        ['about_title', 'About Me'],
        ['about_text_1', "I am Sulyman Abdulrafiu Kehinde, an Islamic educator, Qur'anic memorization and Tajwid instructor, Arabic language specialist, curriculum developer, web designer, and educational technology enthusiast. My academic and professional journey spans Islamic sciences, Arabic and Qur'anic education, teaching, curriculum development, and digital design. I am committed to continuous learning and to developing expertise that enables me to contribute meaningfully to both Islamic education and the wider educational landscape."],
        ['approach_title', 'Professional Approach'],
        ['approach_text', "With a foundation in Islamic sciences and education, complemented by modern web technologies and digital design, I approach educational challenges from both a scholarly and technological perspective. I seek to translate educational needs into practical solutions, whether through curriculum development, instructional resources, digital platforms, or engaging learning experiences."],
        ['mission_title', 'Mission'],
        ['mission_text', 'My mission is to empower educational institutions and individuals with meaningful, effective, and sustainable learning solutions. I aim to preserve the richness of Islamic knowledge while improving how it is taught, organized, and accessed through sound pedagogy, thoughtful curriculum design, and purposeful use of technology. Through this work, I hope to contribute to an educational future where authentic knowledge and modern innovation complement one another.'],
        ['education_title', 'Education'],
        ['education_subtitle', 'Academic foundation in Islamic Sciences and Modern Education'],
        ['skills_title', 'Skills & Expertise'],
        ['skills_subtitle', 'Bridging traditional Islamic sciences with modern digital innovation'],
        ['skills_technical', 'Technical Expertise'],
        ['skills_islamic', 'Islamic Sciences'],
        ['skills_competencies', 'Core Competencies'],
        ['projects_title', 'Featured Projects'],
        ['projects_subtitle', 'A synthesis of academic rigor and creative digital mastery'],
        ['btn_projects_all', 'View All Projects'],
        ['philosophy_title', 'Teaching Philosophy'],
        ['philosophy_quote', "\"My teaching philosophy combines authentic Islamic scholarship with engaging modern instructional methods. I believe education should nurture knowledge, character, leadership, and lifelong learning while remaining rooted in the Qur'an and Sunnah.\""],
        ['services_title', 'Services'],
        ['services_subtitle', 'Comprehensive solutions for educational excellence'],
        ['testimonials_title', 'Testimonials'],
        ['testimonials_subtitle', 'What others say about working with me'],
        ['contact_title', "Let's Connect"],
        ['contact_subtitle', "Whether you're looking to engage in Islamic sciences, Arabic and Qur'anic education, educational collaboration, or thoughtful digital innovation, I welcome the opportunity to connect, exchange ideas, and explore meaningful opportunities to work together."],
        ['contact_info_title', 'Contact Information'],
        ['contact_location', 'Available Worldwide'],
        ['contact_location_sub', 'Based in Ilorin, Kwara State, Nigeria.'],
        ['footer_copyright', '\u00a9 2024 Sulyman Abdulrafiu Kehinde. All rights reserved.'],
        ['hero_badges', SEED_HERO_BADGES],
        ['education_items', SEED_EDUCATION],
        ['core_competencies', SEED_COMPETENCIES],
        ['hero_image_url', '/uploads/1786957228275-324253331.jpeg'],
        ['hero_photo_hidden', ''],
        ['custom_styles', '{"#hero-badge-0":{"translateX":"-289px","translateY":"-22px"},"#hero-badge-1":{"translateX":"-87px","translateY":"77px"},"#hero-badge-2":{"translateX":"114px","translateY":"-2px"},"#content-hero-typing":{"fontStyle":"italic"},"#hero-badge-3":{"translateX":"106px","translateY":"-153px"},"#content-about-text-1":{"translateY":"5px","textAlign":"justify","color":"#FFFFFF","fontFamily":"Georgia"},"#content-mission-text":{"textAlign":"justify","color":"#FFFFFF","fontFamily":"Georgia","translateY":"-5px","translateX":"2px"},"#content-approach-text":{"translateX":"-5px","translateY":"13px","color":"#FFFFFF","textAlign":"justify","fontFamily":"Georgia"},"#about-mission-card":{"translateX":"-318px","translateY":"10px"},"#content-philosophy-quote":{"textAlign":"center","fontFamily":"Inter","fontSize":"17px","fontWeight":"bold"},"#content-contact-subtitle":{"color":"#000000"},"#content-skills-technical":{"translateY":"35px"}}']
      ];
      for (const [key, value] of configs) {
        await c.query(`INSERT INTO site_config (config_key, config_value) VALUES ($1, $2) ON CONFLICT (config_key) DO UPDATE SET config_value=EXCLUDED.config_value, updated_at=NOW()`, [key, value]);
      }
    } finally {
      c.release();
    }

    console.log('✅ Database seeded');

  } else {
    // ── Local sql.js mode ──
    const SQL = await initSqlJs();

    if (fs.existsSync(DB_PATH)) {
      db = new SQL.Database(fs.readFileSync(DB_PATH));
      console.log('✅ Database loaded');
    } else {
      console.log('📁 Creating new database...');
      db = new SQL.Database();
      if (!fs.existsSync(path.join(__dirname, 'data'))) {
        fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
      }
      require('./scripts/init-db.js');
      db = new SQL.Database(fs.readFileSync(DB_PATH));
    }

    try {
      const res = db.exec("PRAGMA table_info(testimonials)");
      const cols = res.length ? res[0].values : [];
      if (!cols.some(row => row[1] === 'sort_order')) {
        db.run("ALTER TABLE testimonials ADD COLUMN sort_order INTEGER DEFAULT 0");
        saveDb();
      }
    } catch (e) {}

    function ensureConfig(key, value) {
      const existing = localGet('SELECT config_key FROM site_config WHERE config_key = ?', [key]);
      if (!existing) localRun('INSERT INTO site_config (config_key, config_value) VALUES (?, ?)', [key, value]);
    }
    ensureConfig('education_items', SEED_EDUCATION);
    ensureConfig('core_competencies', SEED_COMPETENCIES);

    console.log('✅ Local SQLite database ready');
  }
}

module.exports = { initDatabase, dbRun, dbGet, dbAll, getDbSave };
