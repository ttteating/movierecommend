/* ============================================================
 * 智影 · 应用主逻辑
 * 路由 / 视图 / 巨幕轮播 / 评分 / 推荐 / 收藏 / 个人中心
 * ============================================================ */
(function () {
  'use strict';

  const UI = window.UI;
  const Api = window.Api;
  const Net = window.Net;
  const CFG = window.APP_CONFIG;

  const App = {
    state: {
      view: null,
      homeCat: null,        // 首页分类筛选 {id, name}
      filterCat: null,      // 头部筛选器 {id, name}
      categories: [],       // 分类列表 [{categoryid, name}]（真实接口或演示 18 类）
      search: { q: '', page: 1, sort: 'rating', order: 'desc' },
      topPage: 1,           // 全部影片分页
      heroTimer: null,
      recommendationRefresh: null,
      recommendationAlsJob: false,
      cleanup: []           // 视图清理函数
    },

    /* ================= 生命周期 ================= */
    INACTIVITY_LIMIT_MS: 60 * 60 * 1000, // 超过 1 小时未刷新需重新登录

    async boot() {
      await Net.probe();
      this.updateEngineBadge();
      this.bindGlobalEvents();
      await this.loadCategories();

      /* 超过 1 小时未刷新 → 强制重新登录 */
      if (Net.expiredByInactivity(this.INACTIVITY_LIMIT_MS)) {
        Net.clearSession();
        setTimeout(() => {
          UI.toast('超过 1 小时未刷新，请重新登录', 'warn');
          this.openAuth('login');
        }, 600);
      }
      await this.restoreSession();
      this.renderTopbar();
      window.addEventListener('hashchange', () => this.route());
      Net.touchActivity();

      /* 演示模式：明确提示当前只有内置演示数据，避免误以为连的是真实后端 */
      if (Net.mode === 'mock' && !sessionStorage.getItem('mock_notified')) {
        sessionStorage.setItem('mock_notified', '1');
        setTimeout(() => {
          UI.toast('演示模式：后端未连接，当前为内置演示数据。启动后端后刷新页面即可自动切换在线模式。', 'warn');
        }, 800);
      }

      /* 挂机超时巡检：页面开着但 1 小时无操作/刷新也强制下线 */
      setInterval(() => {
        if (Net.expiredByInactivity(this.INACTIVITY_LIMIT_MS)) {
          Net.clearSession();
          this.renderTopbar();
          UI.toast('超过 1 小时未刷新，请重新登录', 'warn');
          this.openAuth('login');
          const v = this.state.view;
          if (v && v.needsAuth) this.route();
        }
      }, 30000);

      this.route();
    },

    /* 中文片名 → 英文片名（数据库片名为英文，搜索时自动翻译） */
    zhToEn(q) {
      if (!q || !/[\u4e00-\u9fa5]/.test(q)) return null;
      const dict = {};
      (window.MOCK_MOVIES || []).forEach(m => {
        if (m.name_zh && m.moviename) dict[m.name_zh] = m.moviename;
      });
      Object.assign(dict, window.ZH2EN_EXTRA || {});
      const qq = q.trim();
      if (dict[qq]) return dict[qq];
      /* 模糊匹配：取能包含查询词的最长中文名 */
      let best = null;
      Object.keys(dict).forEach(zh => {
        if (zh.indexOf(qq) >= 0 || qq.indexOf(zh) >= 0) {
          if (!best || zh.length > best.length) best = zh;
        }
      });
      return best ? dict[best] : null;
    },

    /* 加载分类列表：真实接口 GET /api/movies/categories，失败时用真实库 22 类兜底 */
    async loadCategories() {
      try {
        const res = await Api.categories();
        const data = (res && res.data) || [];
        if (data.length) {
          this.state.categories = data.map(c => ({ categoryid: Number(c.categoryid), name: c.name }));
          return;
        }
      } catch (e) { /* 兜底 */ }
      const real = window.REAL_CATEGORIES || [];
      this.state.categories = (real.length ? real : CFG.GENRES.map((g, i) => ({ categoryid: i + 1, name: g.key })))
        .map(c => ({ categoryid: Number(c.categoryid), name: c.name }));
    },

    updateEngineBadge() {
      /* 侧边栏底部状态块已按组长要求删除,仅更新页脚模式标识 */
      const el = document.getElementById('apiStatus');
      const modeEl = document.getElementById('footerMode');
      const apiEl = document.getElementById('footerApi');
      if (Net.mode === 'real') {
        if (el) el.textContent = '在线模式 · 已连接 API';
        if (modeEl) { modeEl.textContent = '在线模式'; modeEl.className = 'mode-chip online'; }
        if (apiEl) apiEl.textContent = CFG.API_BASE_URL;
        if (el) {
          Api.health().then(r => {
            const msg = (r && r.data && r.data.message) || (r && r.message) || '后端服务正常';
            el.textContent = msg;
          })
            .catch(() => { el.textContent = 'API 已连接（健康检查失败）'; });
        }
      } else {
        if (el) el.textContent = '演示模式 · 内置 Mock 数据';
        if (modeEl) { modeEl.textContent = '演示模式（未连接后端）'; modeEl.className = 'mode-chip demo'; }
        if (apiEl) apiEl.textContent = '接口切换：见 js/config.js → DATA_MODE';
      }
    },

    async restoreSession() {
      if (!Net.isLoggedIn()) return;
      try {
        const res = await Api.me();
        Net.setCurrentUser(res.data);
        Net.setCurrentUserId(res.data.userid);
      } catch (e) {
        Net.clearSession();
      }
    },

    onSessionExpired() {
      UI.toast('登录已失效，请重新登录', 'warn');
      this.renderTopbar();
      this.openAuth('login');
      if (this.state.view && this.state.view.needsAuth) this.route();
    },

    /* ================= 全局事件 ================= */
    bindGlobalEvents() {
      // 顶栏滚动渐变
      const topbar = document.getElementById('topbar');
      const onScroll = UI.throttle(() => {
        topbar.classList.toggle('scrolled', window.scrollY > 24);
      }, 80);
      window.addEventListener('scroll', onScroll, { passive: true });
      onScroll();

      // 搜索
      const input = document.getElementById('searchInput');
      const go = () => this.doSearch();
      document.getElementById('searchGoBtn').addEventListener('click', go);
      input.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });

      // 筛选弹层
      document.getElementById('searchFilterBtn').addEventListener('click', e => {
        e.stopPropagation();
        this.renderFilterPop();
        const pop = document.getElementById('filterPop');
        pop.hidden = !pop.hidden;
      });
      document.addEventListener('click', e => {
        const pop = document.getElementById('filterPop');
        if (!pop.hidden && !e.target.closest('#searchCapsule') && !e.target.closest('#filterPop')) pop.hidden = true;
      });
      document.getElementById('filterClearBtn').addEventListener('click', () => {
        this.state.filterCat = null;
        this.renderFilterPop();
        if (this.state.view && this.state.view.name === 'search') {
          this.state.search.page = 1;
          this.loadSearch();
        }
      });
      document.getElementById('filterApplyBtn').addEventListener('click', () => {
        document.getElementById('filterPop').hidden = true;
        if (this.state.view && this.state.view.name === 'search') {
          this.state.search.page = 1;
          this.loadSearch();
        } else {
          const cat = this.state.filterCat;
          location.hash = cat ? '#/search?cat=' + cat.id : '#/search';
        }
      });

      // 抽屉 / 弹窗关闭
      document.getElementById('drawerClose').addEventListener('click', () => this.closeDrawer());
      document.getElementById('drawerLayer').addEventListener('click', e => {
        if (e.target === e.currentTarget) this.closeDrawer();
      });
      document.getElementById('lightboxClose').addEventListener('click', () => {
        document.getElementById('lightbox').hidden = true;
      });
      document.getElementById('lightbox').addEventListener('click', e => {
        if (e.target === e.currentTarget) document.getElementById('lightbox').hidden = true;
      });
    },

    /* ================= 路由 ================= */
    route() {
      // 清理旧视图
      if (this.state.heroTimer) { clearInterval(this.state.heroTimer); this.state.heroTimer = null; }
      (this.state.cleanup || []).forEach(fn => { try { fn(); } catch (e) { /* noop */ } });
      this.state.cleanup = [];
      Net.touchActivity();

      const hash = location.hash || '#/';
      const parts = hash.replace(/^#\/?/, '').split('?');
      const path = parts[0];
      const params = new URLSearchParams(parts[1] || '');
      const segs = path.split('/').filter(Boolean);
      const view = document.getElementById('view');
      this.setActiveNav(path);

      const render = (name, fn, needsAuth) => {
        this.state.view = { name, needsAuth };
        UI.scrollTop();
        fn().catch(err => {
          console.error(err);
          view.innerHTML = '<div class="state-box"><div class="state-ico">⚠️</div><div class="state-title">页面加载失败</div><div class="state-sub">' + UI.esc(err.detail || err.message || '未知错误') + '</div><button class="btn-primary" onclick="location.reload()">刷新重试</button></div>';
        });
      };

      if (segs.length === 0) render('home', () => this.loadHome());
      else if (segs[0] === 'search') {
        this.state.search.q = params.get('q') || '';
        if (params.get('cat')) {
          const id = Number(params.get('cat'));
          const cat = (this.state.categories || []).find(c => Number(c.categoryid) === id);
          this.state.filterCat = cat ? { id, name: cat.name, cn: cat.name } : { id, name: '分类 ' + id, cn: '分类 ' + id };
        }
        this.state.search.page = 1;
        render('search', () => this.loadSearch());
      }
      else if (segs[0] === 'movie') render('detail', () => this.loadDetail(segs[1]));
      else if (segs[0] === 'rate') render('rate', () => this.loadRate(), true);
      else if (segs[0] === 'recommend') render('recommend', () => this.loadRecommend(), true);
      else if (segs[0] === 'top') render('top', () => this.loadTop());
      else if (segs[0] === 'reviews') render('reviews', () => this.loadReviews());
      else if (segs[0] === 'myratings') render('myratings', () => this.loadMyRatings(), true);
      else if (segs[0] === 'myfavorites') render('myfavorites', () => this.loadMyFavorites(), true);
      else if (segs[0] === 'mycomments') render('mycomments', () => this.loadMyComments(), true);
      else if (segs[0] === 'admin') render('admin', () => this.loadAdmin());
      else render('home', () => this.loadHome());

      // 关闭浮动层
      document.getElementById('filterPop').hidden = true;
    },

    setActiveNav(path) {
      const map = { '': 'home', search: null, movie: null, rate: 'rate', recommend: 'recommend', top: 'top', reviews: 'reviews', myratings: 'myratings', myfavorites: 'myfavorites', mycomments: 'mycomments', admin: null };
      const key = map[path.split('/')[0]];
      document.querySelectorAll('.nav-item').forEach(a => a.classList.toggle('active', a.dataset.route === key));
    },

    requireAuth(openModal) {
      if (Net.isLoggedIn()) return true;
      if (openModal !== false) this.openAuth('login');
      return false;
    },

    doSearch() {
      const q = document.getElementById('searchInput').value.trim();
      if (!q) { UI.toast('请输入要搜索的关键词', 'warn'); return; }
      this.state.search.q = q;
      location.hash = '#/search?q=' + encodeURIComponent(q);
    },

    /* ================= 顶栏用户区 ================= */
    renderTopbar() {
      const el = document.getElementById('topbarUser');
      const user = Net.currentUser();
      if (!user || !Net.isLoggedIn()) {
        el.innerHTML = `
          <button class="pill ghost" id="hdrLogin">登录</button>
          <button class="pill solid" id="hdrRegister">注册</button>`;
        document.getElementById('hdrLogin').addEventListener('click', () => this.openAuth('login'));
        document.getElementById('hdrRegister').addEventListener('click', () => this.openAuth('register'));
        return;
      }
      const avatar = user.avatar ? `<img class="hdr-avatar-img" src="${UI.esc(user.avatar)}" onerror="UI.posterOnError(this,'${UI.esc(user.username)}')">`
        : `<span class="hdr-avatar-letter">${UI.esc((user.username || '?').slice(0, 1).toUpperCase())}</span>`;
      el.innerHTML = `
        <div class="hdr-user" id="hdrUser">
          <span class="hdr-avatar">${avatar}</span>
          <span class="hdr-welcome">欢迎您，<b>${UI.esc(user.username)}</b></span>
          <svg class="hdr-caret" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
          <div class="hdr-drop" id="hdrDrop" hidden>
            <div class="drop-item" data-act="profile">👤 我的资料</div>
            <div class="drop-item" data-act="password">🔒 修改密码</div>
            <div class="drop-item" data-act="rate">⭐ 重新打分</div>
            <div class="drop-item" data-act="myratings">🎞️ 我的评分</div>
            <div class="drop-item" data-act="myfavorites">❤️ 我的收藏</div>
            <div class="drop-sep"></div>
            <div class="drop-item danger" data-act="logout">⏻ 退出登录</div>
          </div>
        </div>`;
      document.getElementById('hdrUser').addEventListener('click', e => {
        e.stopPropagation();
        const drop = document.getElementById('hdrDrop');
        drop.hidden = !drop.hidden;
      });
      document.addEventListener('click', e => {
        const drop = document.getElementById('hdrDrop');
        if (drop && !drop.hidden && !e.target.closest('#hdrUser')) drop.hidden = true;
      });
      document.getElementById('hdrDrop').addEventListener('click', e => {
        const item = e.target.closest('.drop-item');
        if (!item) return;
        const act = item.dataset.act;
        document.getElementById('hdrDrop').hidden = true;
        if (act === 'logout') this.logout();
        else if (act === 'profile') this.openProfile();
        else if (act === 'password') this.openPassword();
        else if (act === 'rate') location.hash = '#/rate';
        else if (act === 'myratings') location.hash = '#/myratings';
        else if (act === 'myfavorites') location.hash = '#/myfavorites';
      });
    },

    async logout() {
      /* 通知后端退出（使已签发令牌失效），失败也照常清除本地会话 */
      try { await Api.logout(); } catch (e) { /* 网络或令牌问题不阻塞退出 */ }
      Net.clearSession();
      UI.toast('已安全退出登录');
      this.renderTopbar();
      const v = this.state.view;
      if (v && v.needsAuth) location.hash = '#/';
      else this.route();
    },

    /* ================= 筛选弹层 ================= */
    catLabel(cat) {
      const cn = (window.MOCK_GENRE_CN || {})[cat.name];
      return cn || cat.name;
    },
    renderFilterPop() {
      const grid = document.getElementById('filterPopGrid');
      let html = `<button type="button" class="filter-chip ${!this.state.filterCat ? 'active' : ''}" data-id="0">全部</button>`;
      (this.state.categories || []).forEach(c => {
        const active = this.state.filterCat && this.state.filterCat.id === Number(c.categoryid);
        html += `<button type="button" class="filter-chip ${active ? 'active' : ''}" data-id="${c.categoryid}" title="${UI.esc(c.name)}">${UI.esc(this.catLabel(c))}</button>`;
      });
      grid.innerHTML = html;
      grid.querySelectorAll('.filter-chip').forEach(b => b.addEventListener('click', () => {
        const id = Number(b.dataset.id);
        const cat = id > 0 ? (this.state.categories || []).find(c => Number(c.categoryid) === id) : null;
        this.state.filterCat = cat ? { id: Number(cat.categoryid), name: cat.name } : null;
        this.renderFilterPop();
      }));
    },

    /* ================= 首页 ================= */
    async loadHome() {
      const view = document.getElementById('view');
      view.innerHTML = `
        <section class="home">
          <div id="heroMount"></div>
          <div class="home-body">
            <div class="home-main">
              <div id="pillsMount" class="cat-pills-wrap"></div>
              <div id="railMainMount"></div>
              <div id="railNewMount"></div>
              <div id="railGuessMount"></div>
            </div>
            <aside class="home-side">
              <div id="topMount"></div>
              <div id="reviewMount"></div>
            </aside>
          </div>
        </section>`;

      await this.loadHero();
      this.renderCatPills();
      await this.loadRailMain();
      this.loadRailNew();
      this.loadRailGuess();
      this.loadTop10();
      this.loadHomeReviews();
    },

    /* ---- 模块 A：巨幕轮播 ---- */
    async loadHero() {
      const mount = document.getElementById('heroMount');
      let items = [];
      if (Net.mode === 'mock') {
        const ids = [148478, 4993, 318, 98809, 109487]; // 大圣归来/魔戒/肖申克/霍比特人/星际穿越
        items = ids.map(id => window.MOCK_MOVIES.find(m => m.movieid === id)).filter(Boolean);
      } else {
        try {
          const res = await Api.movies({ sort_by: 'rating', order: 'desc', page: 1, page_size: 10 });
          items = (res.data.items || []).slice(0, 5).filter(m => m.picture);
          if (items.length < 3) {
            const r = await Api.randomMovies();
            const extra = (r.data || []).filter(m => m.picture);
            const have = new Set(items.map(m => m.movieid));
            extra.forEach(m => { if (!have.has(m.movieid)) items.push(m); });
            items = items.slice(0, 5);
          }
        } catch (e) { /* 保留空，显示兜底 */ }
      }
      if (!items.length) {
        mount.innerHTML = '<div class="hero hero-empty"><div class="hero-empty-text">暂无影片数据，请检查后端服务</div></div>';
        return;
      }

      let idx = 0;
      const renderSlide = () => {
        const m = items[idx];
        const bg = UI.backdropUrl(m.picture);
        const year = UI.fmtYear(m.releasetime);
        const genres = UI.parseGenres(m.typelist).slice(0, 3);
        const zh = m.name_zh || '';
        const en = m.moviename || '';
        const rating = UI.fmtRating(m.averating);
        const tagline = m.tagline || (m.description ? String(m.description).slice(0, 80) + '…' : '');
        return `
          <div class="hero-slide ${idx === 0 ? 'active' : ''}" data-i="${idx}">
            <div class="hero-bg-wrap">
              <img class="hero-bg" src="${UI.esc(bg || '')}" alt="" onerror="UI.posterOnError(this,'${UI.esc(zh || en)}')">
              <div class="hero-vignette"></div>
            </div>
            <div class="hero-inner">
              <div class="hero-info">
                <div class="hero-badges">
                  <span class="hero-badge gold"><svg viewBox="0 0 24 24" width="13" height="13"><path d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 16.9l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9Z" fill="currentColor"/></svg>${rating} 分</span>
                  ${genres.map(g => `<span class="hero-badge">${UI.esc(UI.genreCn(g))}</span>`).join('')}
                </div>
                <h1 class="hero-title"><span class="hero-title-zh">${UI.esc(zh)}</span><span class="hero-title-en">${UI.esc(en)}${year ? ' · ' + year : ''}</span></h1>
                <p class="hero-tagline">${UI.esc(tagline)}</p>
                <div class="hero-actions">
                  <button class="hero-btn primary" data-act="detail" data-id="${m.movieid}">
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M7 4.5v15l13-7.5Z"/></svg>立即查看详情
                  </button>
                  <button class="hero-btn ghost" data-act="rate">
                    <svg viewBox="0 0 24 24" width="16" height="16"><path d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 16.9l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9Z" fill="currentColor"/></svg>参与打分定制推荐
                  </button>
                </div>
              </div>
              <div class="hero-poster">
                ${UI.posterImg(m.picture, zh || en, '')}
              </div>
            </div>
          </div>`;
      };

      mount.innerHTML = `
        <div class="hero" id="hero">
          <div class="hero-slides" id="heroSlides">${items.map((m, i) => { idx = i; return renderSlide(); }).join('')}</div>
          <div class="hero-controls">
            <button class="hero-arrow" id="heroPrev" type="button" aria-label="上一部">
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="m15 5-7 7 7 7"/></svg>
            </button>
            <div class="hero-thumbs" id="heroThumbs">
              ${items.map((m, i) => `
                <button type="button" class="hero-thumb ${i === 0 ? 'active' : ''}" data-i="${i}">
                  ${UI.posterImg(m.picture, m.name_zh || m.moviename, '')}
                  <span class="hero-thumb-name">${UI.esc(m.name_zh || m.moviename)}</span>
                  <span class="hero-thumb-bar"></span>
                </button>`).join('')}
            </div>
            <button class="hero-arrow" id="heroNext" type="button" aria-label="下一部">
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 5 7 7-7 7"/></svg>
            </button>
          </div>
        </div>`;

      const hero = document.getElementById('hero');
      const slides = hero.querySelectorAll('.hero-slide');
      const thumbs = hero.querySelectorAll('.hero-thumb');

      const goTo = (i, user) => {
        idx = (i + items.length) % items.length;
        slides.forEach((s, j) => s.classList.toggle('active', j === idx));
        thumbs.forEach((t, j) => t.classList.toggle('active', j === idx));
        if (user) restartAuto();
      };
      const restartAuto = () => {
        if (this.state.heroTimer) clearInterval(this.state.heroTimer);
        this.state.heroTimer = setInterval(() => goTo(idx + 1, false), CFG.HERO_INTERVAL);
      };

      hero.querySelector('#heroPrev').addEventListener('click', () => goTo(idx - 1, true));
      hero.querySelector('#heroNext').addEventListener('click', () => goTo(idx + 1, true));
      thumbs.forEach(t => {
        t.addEventListener('click', () => goTo(Number(t.dataset.i), true));
        t.addEventListener('mouseenter', () => goTo(Number(t.dataset.i), true));
      });
      hero.addEventListener('click', e => {
        const b = e.target.closest('[data-act]');
        if (!b) return;
        if (b.dataset.act === 'detail') location.hash = '#/movie/' + b.dataset.id;
        else if (b.dataset.act === 'rate') this.requireAuth() && (location.hash = '#/rate');
      });
      restartAuto();
      this.state.cleanup.push(() => { if (this.state.heroTimer) clearInterval(this.state.heroTimer); });
    },

    /* ---- 模块 B：分类胶囊 ---- */
    renderCatPills() {
      const mount = document.getElementById('pillsMount');
      let html = `<button type="button" class="cat-pill ${!this.state.homeCat ? 'active' : ''}" data-id="0"><span>全部</span><em>All</em></button>`;
      (this.state.categories || []).forEach(c => {
        const active = this.state.homeCat && this.state.homeCat.id === Number(c.categoryid);
        html += `<button type="button" class="cat-pill ${active ? 'active' : ''}" data-id="${c.categoryid}"><span>${UI.esc(this.catLabel(c))}</span><em>${UI.esc(c.name)}</em></button>`;
      });
      mount.innerHTML = html;
      mount.querySelectorAll('.cat-pill').forEach(b => b.addEventListener('click', () => {
        const id = Number(b.dataset.id);
        const cat = id > 0 ? (this.state.categories || []).find(c => Number(c.categoryid) === id) : null;
        this.state.homeCat = cat ? { id: Number(cat.categoryid), name: cat.name } : null;
        this.renderCatPills();
        this.loadRailMain();
      }));
    },

    /* ---- 电影卡片 ---- */
    movieCard(m, opts) {
      opts = opts || {};
      const zh = m.name_zh || m.moviename || '';
      const en = (m.name_zh && m.moviename && m.moviename !== m.name_zh) ? m.moviename : '';
      const year = UI.fmtYear(m.releasetime);
      const rating = Number(m.averating);
      const isNew = year && Number(year) >= new Date().getFullYear() - 1;
      const isHot = (m.numrating || 0) >= 300;
      const isTop = !isNaN(rating) && rating >= 4.4;
      const badge = isTop ? '<span class="poster-badge gold">高分</span>'
        : isNew ? '<span class="poster-badge green">新片</span>'
        : isHot ? '<span class="poster-badge hot">热播</span>' : '';
      const rank = opts.rank ? `<span class="rank-badge r${Math.min(3, opts.rank)}">${opts.rank}</span>` : '';
      return `
        <article class="movie-card" data-id="${m.movieid}">
          <div class="poster">
            ${UI.posterImg(m.picture, zh, '')}
            ${badge}${rank}
            ${!isNaN(rating) ? `<span class="poster-score">${UI.fmtRating(rating)}</span>` : ''}
            <div class="poster-shade"></div>
            <div class="poster-actions">
              <button type="button" class="pa-btn primary" data-act="detail">查看详情</button>
              <button type="button" class="pa-btn" data-act="quickrate">快速评分</button>
            </div>
          </div>
          <div class="mc-info">
            <h3 class="mc-name" title="${UI.esc(zh)}${en ? ' ' + UI.esc(en) : ''}">${UI.esc(zh)}</h3>
            <div class="mc-sub">${UI.esc(en || year || '')}</div>
            <div class="mc-rating">${UI.starsHtml(rating)}<span class="mc-score">${UI.fmtRating(rating)}</span></div>
          </div>
        </article>`;
    },

    bindCardActions(scope) {
      scope.querySelectorAll('.movie-card').forEach(card => {
        const id = card.dataset.id;
        const detailBtn = card.querySelector('[data-act="detail"]');
        const rateBtn = card.querySelector('[data-act="quickrate"]');
        card.addEventListener('click', e => {
          if (e.target.closest('[data-act]')) return;
          location.hash = '#/movie/' + id;
        });
        if (detailBtn) detailBtn.addEventListener('click', () => { location.hash = '#/movie/' + id; });
        if (rateBtn) rateBtn.addEventListener('click', e => {
          e.stopPropagation();
          this.openQuickRate(id, rateBtn);
        });
      });
    },

    railHtml(title, sub, trackId) {
      return `
        <section class="rail">
          <div class="rail-head">
            <h2 class="rail-title">${UI.esc(title)}</h2>
            <div class="rail-tools">
              <span class="rail-pager" id="${trackId}-pager"><b>1</b> / 1</span>
              <button type="button" class="rail-arrow" data-dir="-1" aria-label="上一屏">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="m15 5-7 7 7 7"/></svg>
              </button>
              <button type="button" class="rail-arrow" data-dir="1" aria-label="下一屏">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 5 7 7-7 7"/></svg>
              </button>
            </div>
          </div>
          <div class="rail-track" id="${trackId}"></div>
        </section>`;
    },

    fillRail(trackId, movies, title) {
      const track = document.getElementById(trackId);
      if (!track) return;
      if (!movies || !movies.length) {
        track.innerHTML = '<div class="rail-empty">暂无影片数据</div>';
        return;
      }
      track.innerHTML = movies.map((m, i) => this.movieCard(m, {})).join('');
      this.bindCardActions(track);
      const pager = document.getElementById(trackId + '-pager');
      const arrows = track.closest('.rail').querySelectorAll('.rail-arrow');
      UI.bindRailPager(track, pager, arrows[0], arrows[1]);
      arrows.forEach(a => a.addEventListener('click', () => UI.slideRail(track, Number(a.dataset.dir))));
    },

    /* ---- 模块 C：电影推荐滑轨 ---- */
    async loadRailMain() {
      const mount = document.getElementById('railMainMount');
      const cat = this.state.homeCat;
      mount.innerHTML = this.railHtml(cat ? this.catLabel(cat) + ' · 精选影片' : '电影推荐', '', 'railMain');
      const track = document.getElementById('railMain');
      track.innerHTML = UI.skeletonCards(CFG.RAIL_PER_PAGE);
      try {
        const res = await Api.movies({ category_id: cat ? cat.id : null, sort_by: 'rating', order: 'desc', page: 1, page_size: 30 });
        const movies = res.data.items || [];
        if (movies.length < 8 && !cat && Net.mode === 'mock') {
          this.fillRail('railMain', window.MOCK_MOVIES.slice(0, 24), '');
          return;
        }
        this.fillRail('railMain', movies, '');
      } catch (e) {
        document.getElementById('railMain').innerHTML = `<div class="rail-empty">${UI.esc(e.detail || '加载失败')}</div>`;
      }
    },

    async loadRailNew() {
      const mount = document.getElementById('railNewMount');
      mount.innerHTML = this.railHtml('新片热映', '', 'railNew');
      const track = document.getElementById('railNew');
      track.innerHTML = UI.skeletonCards(CFG.RAIL_PER_PAGE);
      try {
        const res = await Api.movies({ sort_by: 'release_time', order: 'desc', page: 1, page_size: 24 });
        this.fillRail('railNew', res.data.items || [], '');
      } catch (e) {
        document.getElementById('railNew').innerHTML = `<div class="rail-empty">${UI.esc(e.detail || '加载失败')}</div>`;
      }
    },

    async loadRailGuess() {
      const mount = document.getElementById('railGuessMount');
      mount.innerHTML = this.railHtml('为你精选 · 冷启动候选', '', 'railGuess');
      const track = document.getElementById('railGuess');
      track.innerHTML = UI.skeletonCards(CFG.RAIL_PER_PAGE);
      try {
        const res = await Api.randomMovies();
        const items = (res.data || []).slice(0, 12);
        this.fillRail('railGuess', items, '');
      } catch (e) {
        document.getElementById('railGuess').innerHTML = `<div class="rail-empty">${UI.esc(e.detail || '加载失败')}</div>`;
      }
    },

    /* ---- 一周口碑榜 ---- */
    async loadTop10() {
      const mount = document.getElementById('topMount');
      mount.innerHTML = `
        <div class="side-card top-card">
          <div class="side-card-head">
            <h3 class="side-card-title">🏆 一周口碑榜</h3>
            <a href="#/top" class="side-card-more">更多榜单 »</a>
          </div>
          <ol class="top-list" id="topList">${'<li class="sk-li"></li>'.repeat(6)}</ol>
        </div>`;
      const list = document.getElementById('topList');
      try {
        const res = await Api.movies({ sort_by: 'rating', order: 'desc', page: 1, page_size: 10 });
        const items = (res.data.items || []).slice(0, 10);
        list.innerHTML = items.map((m, i) => {
          const zh = m.name_zh || m.moviename;
          const genres = UI.parseGenres(m.typelist).slice(0, 2).map(g => UI.genreCn(g)).join(' / ');
          return `
            <li class="top-item" data-id="${m.movieid}">
              <span class="top-rank ${i < 3 ? 'top3' : ''}">${i + 1}</span>
              <div class="top-info">
                <div class="top-name">${UI.esc(zh)}</div>
                <div class="top-genre">${UI.esc(genres || UI.fmtYear(m.releasetime))}</div>
              </div>
              <span class="top-score">${UI.fmtRating(m.averating)}<i>分</i></span>
              <span class="top-hover-poster">${UI.posterImg(m.picture, zh, '')}</span>
            </li>`;
        }).join('');
        list.querySelectorAll('.top-item').forEach(li => li.addEventListener('click', () => {
          location.hash = '#/movie/' + li.dataset.id;
        }));
      } catch (e) {
        list.innerHTML = `<li class="top-empty">${UI.esc(e.detail || '加载失败')}</li>`;
      }
    },

    /* ---- 模块 D：热门影评精选 ---- */
    reviewCard(r, full) {
      const m = r.movie || {};
      const zh = m.name_zh || m.moviename || '';
      return `
        <article class="review-card ${full ? 'full' : ''}" data-movie="${m.movieid || ''}">
          <div class="review-poster">${m.picture ? UI.posterImg(m.picture, zh, '') : ''}</div>
          <div class="review-body">
            <h4 class="review-title">${UI.esc(r.title)}${r.spoiler ? '<span class="review-spoiler">剧透提醒</span>' : ''}</h4>
            <div class="review-meta">
              <span class="review-user">${UI.esc(r.username)}</span>
              <span>评论《${UI.esc(zh)}》</span>
              <span class="review-stars">${UI.stars5Html(r.rating)}</span>
              <span class="review-likes">👍 ${UI.fmtNum(r.likes)}</span>
            </div>
            <p class="review-content ${full ? '' : 'clamp'}">${UI.esc(r.content)}</p>
            <div class="review-actions">
              ${full ? '' : `<button type="button" class="review-link" data-act="full">（全文）</button>`}
              ${full ? `<button type="button" class="review-link" data-act="movie">查看《${UI.esc(zh)}》详情 »</button>` : ''}
            </div>
          </div>
        </article>`;
    },

    bindReviewActions(scope) {
      scope.querySelectorAll('.review-card').forEach(c => {
        /* 点击整张影评卡片 → 跳转对应电影详情页 */
        if (c.dataset.movie) {
          c.classList.add('clickable');
          c.addEventListener('click', e => {
            if (e.target.closest('[data-act]')) return;
            location.hash = '#/movie/' + c.dataset.movie;
          });
        }
        c.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', e => {
          e.stopPropagation();
          const act = b.dataset.act;
          if (act === 'movie' && c.dataset.movie) location.hash = '#/movie/' + c.dataset.movie;
          if (act === 'full' && c.dataset.movie) location.hash = '#/reviews';
        }));
      });
    },

    async loadHomeReviews() {
      const mount = document.getElementById('reviewMount');
      mount.innerHTML = `
        <div class="side-card review-side-card">
          <div class="side-card-head">
            <h3 class="side-card-title">💬 热门影评精选</h3>
            <a href="#/reviews" class="side-card-more">更多 »</a>
          </div>
          <div id="homeReviews">${'<div class="sk-line w80"></div><div class="sk-line w60"></div><div class="sk-line w90"></div>'.repeat(2)}</div>
        </div>`;
      const box = document.getElementById('homeReviews');
      try {
        const reviews = await Api.reviews();
        box.innerHTML = reviews.slice(0, 3).map(r => this.reviewCard(r, false)).join('');
        this.bindReviewActions(box);
      } catch (e) {
        box.innerHTML = `<div class="rail-empty">${UI.esc(e.detail || '加载失败')}</div>`;
      }
    },

    /* ================= 搜索页 ================= */
    async loadSearch() {
      const view = document.getElementById('view');
      const q = this.state.search.q || '';
      const cat = this.state.filterCat;
      /* 新库同时含豆瓣中文片名与 MovieLens 英文片名:中文查询先按原文搜索,
         若无结果再翻译成英文片名兜底(兼容未导入豆瓣的英文行)。 */
      const zhMapped = this.zhToEn(q);
      view.innerHTML = `
        <section class="page">
          <div class="page-head">
            <h1 class="page-title">搜索<span class="page-title-sub">${q ? '“' + UI.esc(q) + '”' : '全部影片'}${cat ? ' · ' + UI.esc(this.catLabel(cat)) : ''}</span></h1>
            <div id="searchMappedNote"></div>
            <div class="sort-tabs" id="sortTabs">
              <button type="button" class="sort-tab ${this.state.search.sort === 'rating' ? 'active' : ''}" data-sort="rating">评分最高</button>
              <button type="button" class="sort-tab ${this.state.search.sort === 'popularity' ? 'active' : ''}" data-sort="popularity">热度最高</button>
              <button type="button" class="sort-tab ${this.state.search.sort === 'release_time' ? 'active' : ''}" data-sort="release_time">最新上映</button>
            </div>
          </div>
          <div id="searchGrid" class="movie-grid">${UI.skeletonCards(12)}</div>
          <div id="searchPager" class="pager"></div>
        </section>`;

      document.getElementById('sortTabs').querySelectorAll('.sort-tab').forEach(t => t.addEventListener('click', () => {
        this.state.search.sort = t.dataset.sort;
        this.state.search.page = 1;
        this.loadSearch();
      }));

      const grid = document.getElementById('searchGrid');
      const noteBox = document.getElementById('searchMappedNote');
      const doSearch = async (query) => {
        const res = await Api.movies({
          q: query || null, category_id: cat ? cat.id : null,
          sort_by: this.state.search.sort, order: 'desc',
          page: this.state.search.page, page_size: 24
        });
        return { items: res.data.items || [], total: res.data.total || 0 };
      };

      try {
        let result = await doSearch(q);
        let usedMapped = false;
        /* 中文无结果时,用英文片名翻译兜底再查一次 */
        if (!result.items.length && zhMapped && zhMapped !== q) {
          result = await doSearch(zhMapped);
          usedMapped = result.items.length > 0;
        }
        const { items, total } = result;
        if (usedMapped) {
          noteBox.innerHTML = `<div class="search-mapped-note">🔤 中文名未直接命中,已自动匹配英文片名:<b>${UI.esc(zhMapped)}</b></div>`;
        }
        if (items.length) {
          grid.innerHTML = items.map(m => this.movieCard(m, {})).join('');
        } else {
          const isZh = /[\u4e00-\u9fa5]/.test(q);
          const hint = isZh
            ? '数据库同时收录了豆瓣中文片名与英文原片名(如 肖申克的救赎 / Shawshank、阿凡达 / Avatar)。仍未找到时,请试试英文片名,或点击下方按钮向管理员反馈。'
            : '试试更换关键词,或检查后端是否已启动。';
          grid.innerHTML = `
            <div class="state-box">
              <div class="state-ico">🔍</div>
              <div class="state-title">没有找到相关影片</div>
              <div class="state-sub">${UI.esc(hint)}</div>
              ${q ? `<button type="button" class="btn-primary" id="feedbackFromSearch">📮 向管理员反馈这部缺失的影片</button>` : ''}
            </div>`;
          const fbBtn = document.getElementById('feedbackFromSearch');
          if (fbBtn) fbBtn.addEventListener('click', () => {
            if (!this.requireAuth()) return;
            this.openFeedbackForm();
            setTimeout(() => {
              const el = document.getElementById('fbMoviename');
              if (el) el.value = q;
            }, 50);
          });
        }
        this.bindCardActions(grid);
        this.renderPager('searchPager', total, 24, this.state.search.page, page => {
          this.state.search.page = page;
          this.loadSearch();
        });
      } catch (e) {
        grid.innerHTML = `<div class="state-box"><div class="state-ico">⚠️</div><div class="state-title">搜索失败</div><div class="state-sub">${UI.esc(e.detail || '')}</div></div>`;
      }
    },

    renderPager(id, total, pageSize, current, onPage) {
      const el = document.getElementById(id);
      if (!el) return;
      const pages = Math.max(1, Math.ceil(total / pageSize));
      if (pages <= 1) { el.innerHTML = ''; return; }
      let html = `<button type="button" class="pager-btn" data-p="${current - 1}" ${current <= 1 ? 'disabled' : ''}>‹ 上一页</button>`;
      const start = Math.max(1, Math.min(current - 2, pages - 4));
      for (let p = start; p <= Math.min(pages, start + 4); p++) {
        html += `<button type="button" class="pager-num ${p === current ? 'active' : ''}" data-p="${p}">${p}</button>`;
      }
      html += `<button type="button" class="pager-btn" data-p="${current + 1}" ${current >= pages ? 'disabled' : ''}>下一页 ›</button>`;
      el.innerHTML = `<span class="pager-total">共 ${total} 部</span>` + html;
      el.querySelectorAll('[data-p]').forEach(b => b.addEventListener('click', () => {
        const p = Number(b.dataset.p);
        if (p >= 1 && p <= pages && p !== current) onPage(p);
      }));
    },

    /* ================= 电影详情页 ================= */
    async loadDetail(movieid) {
      const view = document.getElementById('view');
      view.innerHTML = '<div class="page"><div class="detail-skeleton">' + UI.skeletonCards(4) + '</div></div>';
      let movie;
      try {
        const res = await Api.movieDetail(movieid);
        movie = res.data;
      } catch (e) {
        view.innerHTML = `
          <div class="state-box">
            <div class="state-ico">🎬</div>
            <div class="state-title">电影不存在或已删除</div>
            <div class="state-sub">${UI.esc(e.detail || '')}</div>
            <button class="btn-primary" onclick="location.hash='#/'">返回首页</button>
          </div>`;
        return;
      }
      if (!movie) return;

      const zh = movie.name_zh || movie.moviename || '';
      const en = (movie.name_zh && movie.moviename && movie.moviename !== movie.name_zh) ? movie.moviename : '';
      const year = UI.fmtYear(movie.releasetime);
      const genres = UI.parseGenres(movie.typelist);
      /* 真实接口返回 categories: [{categoryid, name}]；老数据回退 typelist（按真实分类表映射） */
      const GENRE_TO_REAL = window.GENRE_TO_REAL || {};
      const REAL_CATEGORIES = window.REAL_CATEGORIES || [];
      const movieCategories = (movie.categories && movie.categories.length)
        ? movie.categories
        : genres.map(g => GENRE_TO_REAL[g] || null)
          .filter(Boolean)
          .map(name => {
            const c = REAL_CATEGORIES.find(x => x.name === name);
            return c ? { categoryid: c.categoryid, name } : null;
          }).filter(Boolean);
      const rating = Number(movie.averating);
      const myRatings = await this.getMyRatingsMap();
      const myScore = myRatings[Number(movie.movieid)] || 0;
      const better = Math.min(97, Math.round(45 + (isNaN(rating) ? 3.5 : rating) * 10));

      view.innerHTML = `
        <section class="page detail-page">
          <div class="detail-top">
            <div class="honor-badges">
              <span class="honor-badge gold">✦ 入选高分电影榜单</span>
            </div>
            <div class="detail-title-row">
              <h1 class="detail-title">${UI.esc(zh)}${en ? ' <span class="detail-title-en">' + UI.esc(en) + '</span>' : ''}${year ? ' <span class="detail-year">(' + year + ')</span>' : ''}</h1>
              <div class="detail-title-actions">
                <button type="button" class="share-btn" id="shareBtn" title="复制链接">↗ 分享</button>
              </div>
            </div>
          </div>

          <div class="detail-core">
            <div class="detail-poster-col">
              <div class="detail-poster">
                ${UI.posterImg(movie.picture, zh, '')}
                <button type="button" class="poster-zoom" id="posterZoom" title="查看大图">🔍 放大预览</button>
              </div>
            </div>

            <div class="detail-meta-col">
              <dl class="meta-list">
                <div class="meta-row"><dt>导演</dt><dd>${UI.esc(movie.director || '未知')}</dd></div>
                <div class="meta-row"><dt>主演</dt><dd>${UI.esc(movie.leadactors || '未知')}</dd></div>
                <div class="meta-row"><dt>类型</dt><dd>${movieCategories.length ? movieCategories.map(c => `<a class="genre-link" href="#/search?cat=${c.categoryid}">${UI.esc(this.catLabel(c))}</a>`).join(' ') : '未知'}</dd></div>
                <div class="meta-row"><dt>上映日期</dt><dd>${UI.esc(UI.fmtDate(movie.releasetime) || '未知')}</dd></div>
                <div class="meta-row"><dt>电影编号</dt><dd>ID: ${UI.esc(movie.movieid)}</dd></div>
              </dl>
            </div>

            <div class="detail-rating-col">
              <div class="rating-board">
                <div class="rb-head">系统综合评分</div>
                <div class="rb-main">
                  <div class="rb-score">${UI.fmtRating(rating)}</div>
                  <div class="rb-right">
                    <div class="rb-stars">${UI.starsHtml(rating, { size: 22 })}</div>
                    <div class="rb-count">${UI.fmtNum(movie.numrating)} 人评价</div>
                  </div>
                </div>
                <div class="rb-compare">好于 <b>${better}%</b> 同类型片</div>
              </div>
            </div>
          </div>

          <div class="rate-bar" id="rateBar">
            <div class="rate-bar-left">
              <span class="rate-bar-label">我的评分与推荐定制</span>
              <div class="fav-pills" id="favPills">
                <button type="button" class="fav-pill" data-status="want_to_watch">＋ 想看</button>
                <button type="button" class="fav-pill" data-status="watched">✓ 看过</button>
              </div>
            </div>
            <div class="rate-bar-mid">
              <span class="rate-bar-tip">评价：</span>
              <div id="detailStars" class="stars-input-lg"></div>
              <span class="rate-word" id="rateWord"></span>
            </div>
            <div class="rate-bar-right">
              <button type="button" class="btn-primary" id="submitScoreBtn">提交评分</button>
            </div>
            <div class="score-chips" id="scoreChips"></div>
          </div>
          <div id="rateResult" class="rate-result" hidden></div>

          <section class="detail-section">
            <h2 class="section-title">《${UI.esc(zh)}》的剧情简介 · · · · · ·</h2>
            <div class="plot-text">${UI.esc(movie.description || '暂无简介')}</div>
          </section>

          <section class="detail-section">
            <h2 class="section-title">热门影评</h2>
            <div class="comment-box">
              <input type="text" id="commentInput" placeholder="写短评…（发布后对所有人可见，1-500 字）" maxlength="500">
              <button type="button" class="btn-primary sm" id="commentSend">写短评</button>
            </div>
            <div id="detailReviews"></div>
          </section>

          <div class="quick-strip-wrap">
            <div class="rail-head">
              <h2 class="rail-title">猜你可能看过 · 顺手再评几部让推荐更精准</h2>
              <button type="button" class="btn-ghost sm" id="batchSubmitBtn" disabled>批量提交评分 (0)</button>
            </div>
            <div class="rail-track quick-track" id="quickTrack"></div>
          </div>

          <section class="detail-section">
            <div class="rail-head">
              <h2 class="section-title">喜欢这部电影的人也喜欢</h2>
              <div class="rail-tools">
                <span class="rail-pager" id="simRail-pager"><b>1</b> / 1</span>
                <button type="button" class="rail-arrow" data-dir="-1"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="m15 5-7 7 7 7"/></svg></button>
                <button type="button" class="rail-arrow" data-dir="1"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 5 7 7-7 7"/></svg></button>
              </div>
            </div>
            <div class="rail-track" id="simRail"></div>
          </section>
        </section>`;

      /* 海报放大 */
      document.getElementById('posterZoom').addEventListener('click', () => this.openLightbox(movie.picture));
      document.querySelector('.detail-poster img').addEventListener('click', () => this.openLightbox(movie.picture));
      document.getElementById('shareBtn').addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(location.href);
          UI.toast('链接已复制，快去分享给朋友吧');
        } catch (e) {
          UI.toast('复制失败，请手动复制地址栏链接', 'warn');
        }
      });

      /* 收藏状态 */
      this.favCache = null;
      const renderFavState = () => {
        let status = null;
        if (Net.mode === 'mock') status = window.MockSvc.myFavoriteStatus(Number(movie.movieid));
        else if (this.favCache) {
          const f = this.favCache.find(x => Number(x.movieid) === Number(movie.movieid));
          status = f ? f.status : null;
        }
        document.querySelectorAll('#favPills .fav-pill').forEach(p => {
          p.classList.toggle('active', status === p.dataset.status);
        });
        return status;
      };
      renderFavState();
      if (Net.isLoggedIn() && Net.mode === 'real') {
        try {
          const res = await Api.myFavorites({ page: 1, page_size: 100 });
          this.favCache = res.data.items || [];
          renderFavState();
        } catch (e) { /* 忽略 */ }
      }
      document.querySelectorAll('#favPills .fav-pill').forEach(p => p.addEventListener('click', async () => {
        if (!this.requireAuth()) return;
        p.disabled = true;
        try {
          const res = await Api.toggleFavorite(Number(movie.movieid), p.dataset.status);
          UI.toast(res.action === 'remove' ? '已取消收藏' : (res.action === 'update' ? '收藏状态已更新' : '收藏成功：' + (p.dataset.status === 'watched' ? '已看' : '想看')), 'ok');
          if (Net.mode === 'mock') { this.favCache = null; renderFavState(); }
          else {
            try { const f = await Api.myFavorites({ page: 1, page_size: 100 }); this.favCache = f.data.items || []; } catch (e) { /* noop */ }
            renderFavState();
          }
        } catch (e) {
          UI.toast(e.detail || '操作失败', 'warn');
          try { const f = await Api.myFavorites({ page: 1, page_size: 100 }); this.favCache = f.data.items || []; renderFavState(); } catch (e2) { /* noop */ }
        }
        p.disabled = false;
      }));

      /* 详情页内嵌星级打分 */
      let myScoreSel = (myScore >= 1 && myScore <= 5) ? myScore : null;
      const starWidget = this.buildStarsInput(myScoreSel, value => {
        myScoreSel = value;
        document.getElementById('rateWord').textContent = value === null ? '' : value + '分 · ' + this.scoreWord(value);
        this.paintScoreChips(value);
      }, true);
      document.getElementById('detailStars').appendChild(starWidget);
      document.getElementById('rateWord').textContent = myScoreSel === null ? '' : myScoreSel + '分 · ' + this.scoreWord(myScoreSel);

      /* 一键档位：1~5 星全部可选（后端评分制为 1-5 分） */
      const chipsMount = document.getElementById('scoreChips');
      chipsMount.innerHTML = [1, 2, 3, 4, 5].map(v => {
        const word = this.scoreWord(v);
        return `<button type="button" class="score-chip" data-v="${v}" title="${v} 分 · ${word}">${'★'.repeat(v)}<i>${v}分 ${word}</i></button>`;
      }).join('');
      this.paintScoreChips = (v) => {
        chipsMount.querySelectorAll('.score-chip').forEach(c => {
          c.classList.toggle('active', Number(c.dataset.v) === v);
        });
      };
      chipsMount.querySelectorAll('.score-chip').forEach(c => c.addEventListener('click', () => {
        const v = Number(c.dataset.v);
        myScoreSel = myScoreSel === v ? null : v;
        starWidget.setValue(myScoreSel);
        document.getElementById('rateWord').textContent = myScoreSel === null ? '' : myScoreSel + '分 · ' + this.scoreWord(myScoreSel);
        this.paintScoreChips(myScoreSel);
      }));
      this.paintScoreChips(myScoreSel);

      document.getElementById('submitScoreBtn').addEventListener('click', async () => {
        if (!this.requireAuth()) return;
        if (myScoreSel === null) { UI.toast('请先选择评分', 'warn'); return; }
        const btn = document.getElementById('submitScoreBtn');
        btn.disabled = true;
        try {
          const ratingResult = await Api.submitRatings([Number(movie.movieid)], [myScoreSel]);
          const user = Net.currentUser();
          const box = document.getElementById('rateResult');
          box.hidden = false;
          box.innerHTML = `
            <div class="rate-success">
              <div class="rate-success-emoji">🎉</div>
              <div>
                <div class="rate-success-title">亲爱的用户：${UI.esc(user ? user.username : '')}，祝贺评分成功！</div>
                <div class="rate-success-sub">您的偏好已记入数据库（personalratings）</div>
              </div>
              <button type="button" class="btn-gold" id="goRecommendBtn">✨ 点击这里为您推荐电影</button>
            </div>`;
          document.getElementById('goRecommendBtn').addEventListener('click', () => {
            location.hash = '#/recommend';
          });
          const refreshMessage = Net.mode !== 'real' ? ''
            : ratingResult.recommendation_refresh_queued ? '，个性化推荐正在后台刷新' : '，推荐刷新任务未提交';
          UI.toast('评分已保存' + refreshMessage, 'ok');
        } catch (e) {
          UI.toast(e.detail || '评分提交失败', 'warn');
        }
        btn.disabled = false;
      });

      /* 快速连评 */
      await this.loadQuickStrip(Number(movie.movieid));

      /* 相似影片 */
      await this.loadSimilarRail(Number(movie.movieid));

      /* 影评（对接真实评论接口 /api/comments/movies/{id}/comments） */
      await this.loadDetailComments(Number(movie.movieid));
    },

    /* ================= 电影评论（真实接口 + 演示仿真） ================= */
    commentItemHtml(c, currentUserId, showMovieLink) {
      const isMine = currentUserId > 0 && Number(c.userid) === currentUserId;
      const avatar = c.avatar
        ? `<img class="ci-avatar-img" src="${UI.esc(c.avatar)}" onerror="UI.posterOnError(this,'${UI.esc(c.username)}')">`
        : `<span class="ci-avatar-letter">${UI.esc((c.username || '?').slice(0, 1).toUpperCase())}</span>`;
      const movieLabel = c.name_zh || c.moviename || '';
      const movieLink = (showMovieLink && c.movieid)
        ? `<a class="ci-movie-link" href="#/movie/${c.movieid}" title="查看电影详情">🎬《${UI.esc(movieLabel)}》</a>`
        : '';
      return `
        <article class="comment-item ${showMovieLink ? 'clickable' : ''}" data-id="${c.commentid}" data-movie="${c.movieid || ''}">
          <div class="ci-avatar">${avatar}</div>
          <div class="ci-body">
            <div class="ci-head">
              <span class="ci-user">${UI.esc(c.username || '影迷')}</span>
              ${movieLink}
              <span class="ci-time">${UI.esc(UI.fmtTime(c.created_at))}</span>
              ${c.moderation_status === 'review_pending' ? '<span class="ci-pending">审核中</span>' : ''}
              <span class="ci-like-badge" title="点赞人数">👍 ${UI.fmtNum(c.like_count || 0)}</span>
            </div>
            <p class="ci-content">${UI.esc(c.content)}</p>
            <div class="ci-actions">
              <button type="button" class="ci-btn ${c.liked ? 'liked' : ''}" data-act="like">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="${c.liked ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.6"><path d="M7 10v11H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h3Zm0 0 4.5-7.5A2.5 2.5 0 0 1 16 5v4h4.2a1.6 1.6 0 0 1 1.6 1.9l-1.6 9a1.6 1.6 0 0 1-1.6 1.3H7"/></svg>
                赞 ${UI.fmtNum(c.like_count || 0)} 人
              </button>
              ${isMine ? '<button type="button" class="ci-btn danger" data-act="delete">删除</button>' : ''}
              ${!isMine ? '<button type="button" class="ci-btn" data-act="report">举报</button>' : ''}
            </div>
          </div>
        </article>`;
    },

    async loadDetailComments(movieid) {
      const box = document.getElementById('detailReviews');
      if (!box) return;
      box.innerHTML = '<div class="sk-line w80"></div><div class="sk-line w60"></div>'.repeat(2);
      const me = Net.currentUser();
      const myId = me ? Number(me.userid) : 0;
      const self = this;

      const render = async () => {
        try {
          const res = await Api.comments(movieid, { page: 1, page_size: 20 });
          const items = (res.data && res.data.items) || [];
          box.innerHTML = items.length
            ? items.map(c => this.commentItemHtml(c, myId)).join('')
            : '<div class="rail-empty">还没有评论，快来抢沙发～</div>';
          box.querySelectorAll('.comment-item').forEach(item => {
            const id = Number(item.dataset.id);
            item.querySelector('[data-act="like"]').addEventListener('click', async e => {
              e.stopPropagation();
              if (!this.requireAuth()) return;
              try {
                const r = await Api.toggleCommentLike(id);
                const liked = r && r.data && r.data.liked;
                UI.toast(liked ? '已点赞 👍' : '已取消点赞');
                render();
              } catch (err) {
                UI.toast(err.detail || '操作失败', 'warn');
              }
            });
            const delBtn = item.querySelector('[data-act="delete"]');
            if (delBtn) delBtn.addEventListener('click', async e => {
              e.stopPropagation();
              if (!window.confirm('确定删除这条评论吗？')) return;
              try {
                await Api.deleteComment(id);
                UI.toast('评论已删除', 'ok');
                render();
              } catch (err) {
                UI.toast(err.detail || '删除失败', 'warn');
              }
            });
            const repBtn = item.querySelector('[data-act="report"]');
            if (repBtn) repBtn.addEventListener('click', e => {
              e.stopPropagation();
              this.openReportModal(id);
            });
          });
        } catch (e) {
          box.innerHTML = `<div class="rail-empty">${UI.esc(e.detail || '评论加载失败')}</div>`;
        }
      };

      document.getElementById('commentSend').addEventListener('click', async () => {
        const input = document.getElementById('commentInput');
        const v = input.value.trim();
        if (!v) { UI.toast('请先写点内容', 'warn'); return; }
        if (!this.requireAuth()) return;
        if (v.length > 500) { UI.toast('评论最多 500 字', 'warn'); return; }
        try {
          await Api.postComment(movieid, v);
          input.value = '';
          UI.toast('评论发布成功', 'ok');
          render();
        } catch (e) {
          UI.toast(e.detail || '评论发布失败', 'warn');
        }
      });

      await render();
    },

    /* 举报评论弹窗 */
    openReportModal(commentid) {
      const reasons = [
        ['malicious_attack', '恶意攻击'],
        ['insulting_language', '侮辱性言论'],
        ['harmful_information', '传播不良信息'],
        ['excessive_promotion', '过度商业推广'],
        ['advertisement', '广告'],
        ['other', '其他']
      ];
      this.openGeneric(`
        <h3 class="g-title">🚩 举报评论</h3>
        <form id="reportForm" class="g-form">
          <div class="report-reasons">
            ${reasons.map((r, i) => `<label class="report-opt"><input type="radio" name="reason" value="${r[0]}" ${i === 0 ? 'checked' : ''}>${r[1]}</label>`).join('')}
          </div>
          <label class="g-field" id="reportDetailField" hidden><span>补充说明（选“其他”时必填）</span><input type="text" id="reportDetail" maxlength="500"></label>
          <div class="g-actions">
            <button type="button" class="btn-ghost" id="reportCancel">取消</button>
            <button type="submit" class="btn-primary">提交举报</button>
          </div>
        </form>`);
      document.getElementById('reportCancel').addEventListener('click', () => this.closeGeneric());
      const form = document.getElementById('reportForm');
      form.addEventListener('change', () => {
        const v = form.querySelector('input[name="reason"]:checked').value;
        document.getElementById('reportDetailField').hidden = v !== 'other';
      });
      form.addEventListener('submit', async e => {
        e.preventDefault();
        const reason = form.querySelector('input[name="reason"]:checked').value;
        const detail = document.getElementById('reportDetail').value.trim();
        try {
          await Api.reportComment(commentid, { reason_code: reason, reason_detail: reason === 'other' ? detail : null });
          this.closeGeneric();
          UI.toast('举报已提交，管理员将尽快处理', 'ok');
        } catch (err) {
          UI.toast(err.detail || '举报失败', 'warn');
        }
      });
    },

    scoreWord(v) {
      return ({ 1: '很差', 2: '较差', 3: '还行', 4: '推荐', 5: '力荐' })[v] || '';
    },

    /* null means no rating has been selected. */
    buildStarsInput(initial, onChange, showBig) {
      const wrap = document.createElement('div');
      wrap.className = 'stars-input' + (showBig ? ' big' : '');
      let val = Number.isInteger(initial) && initial >= 1 && initial <= 5 ? initial : null;
      const paint = (hover) => {
        wrap.querySelectorAll('.si-star').forEach(s => {
          const sv = Number(s.dataset.v);
          s.classList.toggle('on', hover === null ? sv <= (val === null ? -1 : val) : sv <= hover);
        });
      };
      /* 供“一键档位”等外部组件直接赋值 */
      wrap.setValue = (v) => {
        val = Number.isInteger(v) && v >= 1 && v <= 5 ? v : null;
        paint(null);
      };
      for (let i = 1; i <= 5; i++) {
        const star = document.createElement('button');
        star.type = 'button';
        star.className = 'si-star' + (val !== null && i <= val ? ' on' : '');
        star.dataset.v = i;
        star.title = i + ' 分 · ' + this.scoreWord(i);
        star.innerHTML = `<svg viewBox="0 0 24 24" width="30" height="30"><path d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 16.9l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9Z"/></svg>`;
        star.addEventListener('mouseenter', () => paint(i));
        star.addEventListener('mouseleave', () => paint(null));
        star.addEventListener('click', () => {
          val = val === i ? null : i;
          paint(null);
          if (onChange) onChange(val);
        });
        wrap.appendChild(star);
      }
      return wrap;
    },

    async getMyRatingsMap() {
      if (!Net.isLoggedIn()) return {};
      try {
        const res = await Api.myRatings({ page: 1, page_size: 100 });
        const map = {};
        (res.data.items || []).forEach(r => { map[Number(r.movieid)] = Number(r.rating); });
        return map;
      } catch (e) {
        return {};
      }
    },

    /* 快速连评横滑条 */
    async loadQuickStrip(currentId) {
      const track = document.getElementById('quickTrack');
      track.innerHTML = UI.skeletonCards(5);
      let items = [];
      try {
        if (Net.mode === 'mock') items = await Api.ratingCandidates(10);
        else {
          const res = await Api.randomMovies();
          items = (res.data || []).filter(m => Number(m.movieid) !== currentId).slice(0, 10);
        }
      } catch (e) { items = []; }
      items = items.filter(m => Number(m.movieid) !== currentId);

      this.quickSelections = {};
      const renderStrip = () => {
        track.innerHTML = items.map(m => {
          const sel = Object.hasOwn(this.quickSelections, m.movieid) ? this.quickSelections[m.movieid] : null;
          const zh = m.name_zh || m.moviename;
          return `
            <div class="quick-card" data-id="${m.movieid}">
              ${UI.posterImg(m.picture, zh, 'quick-poster')}
              <div class="quick-name">${UI.esc(zh)}</div>
              <div class="quick-score-pills" data-movie="${m.movieid}">
                ${[1, 2, 3, 4, 5].map(v => `<button type="button" class="qsp" data-v="${v}" title="${v} 分 · ${this.scoreWord(v)}">${v}★</button>`).join('')}
              </div>
              <div class="quick-score-word">${sel === null ? '' : sel + '分 · ' + this.scoreWord(sel)}</div>
            </div>`;
        }).join('');
        track.querySelectorAll('.quick-card').forEach(card => {
          const id = Number(card.dataset.id);
          const pills = card.querySelectorAll('.qsp');
          const wordEl = card.querySelector('.quick-score-word');
          const paint = () => {
            const selected = Object.hasOwn(this.quickSelections, id) ? this.quickSelections[id] : null;
            pills.forEach(s => s.classList.toggle('active', selected !== null && Number(s.dataset.v) === selected));
            wordEl.textContent = selected === null ? '' : selected + '分 · ' + this.scoreWord(selected);
          };
          paint();
          pills.forEach(s => s.addEventListener('click', () => {
            const v = Number(s.dataset.v);
            if (this.quickSelections[id] === v) delete this.quickSelections[id];
            else this.quickSelections[id] = v;
            paint();
            this.updateBatchBtn();
          }));
          card.querySelector('.quick-poster').addEventListener('click', () => {
            location.hash = '#/movie/' + id;
          });
        });
      };
      renderStrip();

      const btn = document.getElementById('batchSubmitBtn');
      this.updateBatchBtn = () => {
        const n = Object.keys(this.quickSelections).length;
        btn.textContent = '批量提交评分 (' + n + ')';
        btn.disabled = n === 0;
      };
      btn.addEventListener('click', async () => {
        if (!this.requireAuth()) return;
        const ids = [], scores = [];
        Object.keys(this.quickSelections).forEach(id => { ids.push(Number(id)); scores.push(this.quickSelections[id]); });
        if (!ids.length) return;
        btn.disabled = true;
        try {
          const res = await Api.submitRatings(ids, scores);
          const refreshMessage = Net.mode !== 'real' ? ''
            : res.recommendation_refresh_queued ? '；推荐正在后台刷新' : '；推荐刷新任务未提交';
          UI.toast('批量评分成功，共 ' + res.count + ' 部' + refreshMessage, 'ok');
          this.quickSelections = {};
          renderStrip();
          this.updateBatchBtn();
        } catch (e) {
          UI.toast(e.detail || '批量提交失败', 'warn');
        }
        btn.disabled = false;
      });
    },

    async loadSimilarRail(movieid) {
      const track = document.getElementById('simRail');
      if (!track) return;
      track.innerHTML = UI.skeletonCards(5);
      try {
        const items = await Api.similarMovies(movieid);
        if (!items.length) {
          track.innerHTML = '<div class="rail-empty">暂无相似影片</div>';
          return;
        }
        track.innerHTML = items.map(m => this.movieCard(m, {})).join('');
        this.bindCardActions(track);
        const arrows = track.closest('.detail-section').querySelectorAll('.rail-arrow');
        UI.bindRailPager(track, document.getElementById('simRail-pager'), arrows[0], arrows[1]);
        arrows.forEach(a => a.addEventListener('click', () => UI.slideRail(track, Number(a.dataset.dir))));
      } catch (e) {
        track.innerHTML = `<div class="rail-empty">${UI.esc(e.detail || '加载失败')}</div>`;
      }
    },

    /* ================= 个性打分（冷启动） ================= */
    async loadRate() {
      const view = document.getElementById('view');
      const user = Net.currentUser();
      view.innerHTML = `
        <section class="page rate-page">
          <div class="rate-hero-banner">
            <div class="rate-banner-emoji">⭐</div>
            <div>
              <h1 class="page-title">热烈欢迎用户：<b>${UI.esc(user ? user.username : '')}</b>，请您为以下电影打分：</h1>
            <div class="page-sub">新评分会触发推荐列表后台刷新，并用于后续离线 ALS 模型训练</div>
            </div>
            <button type="button" class="btn-ghost" id="ratedListBtn">🎞️ 已评清单</button>
            <button type="button" class="btn-ghost" id="reshuffleBtn">🔄 换一批</button>
          </div>
          <div id="rateGrid" class="rate-grid">${UI.skeletonCards(10)}</div>
          <div class="rate-footer">
            <div class="rate-progress">
              <span class="rate-progress-label">已评分 <b id="rateCount">0</b> / 10</span>
              <span class="rate-progress-bar"><i id="rateProgressBar" style="width:0%"></i></span>
            </div>
            <button type="button" class="btn-primary lg" id="submitAllBtn" disabled>提交评分</button>
          </div>
        </section>`;

      this.rateSelections = {};
      const self = this;

      async function loadCandidates() {
        const grid = document.getElementById('rateGrid');
        grid.innerHTML = UI.skeletonCards(10);
        let items = [];
        try {
          if (Net.mode === 'mock') items = await Api.ratingCandidates(10);
          else {
            const res = await Api.randomMovies();
            items = (res.data || []).slice(0, 10);
          }
        } catch (e) { /* noop */ }
        self.rateSelections = {};
        if (!items.length) {
          grid.innerHTML = '<div class="state-box"><div class="state-ico">🎬</div><div class="state-title">暂无影片数据</div></div>';
          return;
        }
        grid.innerHTML = items.map((m, i) => {
          const zh = m.name_zh || m.moviename;
          return `
            <div class="rate-card" data-id="${m.movieid}">
              <div class="rate-card-index">${i + 1}</div>
              ${UI.posterImg(m.picture, zh, 'rate-card-poster')}
              <div class="rate-card-name">${UI.esc(zh)}</div>
              <div class="rate-card-sub">${UI.esc(UI.fmtYear(m.releasetime) || '')}${m.averating ? ' · 均分 ' + UI.fmtRating(m.averating) : ''}</div>
              <div class="rate-card-chips">
                ${[1, 2, 3, 4, 5].map(v => `<button type="button" class="rc-chip" data-v="${v}" title="${v} 分 · ${self.scoreWord(v)}">${v}★<i>${self.scoreWord(v)}</i></button>`).join('')}
              </div>
              <div class="rate-card-word"></div>
            </div>`;
        }).join('');

        const words = self.scoreWord.bind(self);
        grid.querySelectorAll('.rate-card').forEach(card => {
          const id = Number(card.dataset.id);
          const chips = card.querySelectorAll('.rc-chip');
          const wordEl = card.querySelector('.rate-card-word');
          const paint = () => {
            const v = Object.hasOwn(self.rateSelections, id) ? self.rateSelections[id] : null;
            chips.forEach(s => s.classList.toggle('active', v !== null && Number(s.dataset.v) === v));
            wordEl.textContent = v === null ? '' : v + '分 · ' + words(v);
          };
          chips.forEach(s => s.addEventListener('click', () => {
            const v = Number(s.dataset.v);
            if (self.rateSelections[id] === v) delete self.rateSelections[id];
            else self.rateSelections[id] = v;
            paint();
            updateProgress();
          }));
        });

        function updateProgress() {
          const n = Object.keys(self.rateSelections).length;
          document.getElementById('rateCount').textContent = n;
          document.getElementById('rateProgressBar').style.width = (n / 10 * 100) + '%';
          /* 评 1 部即可提交,不要求评完 10 部 */
          document.getElementById('submitAllBtn').disabled = n < 1;
        }
        updateProgress();
      }

      await loadCandidates();
      document.getElementById('reshuffleBtn').addEventListener('click', loadCandidates);
      document.getElementById('ratedListBtn').addEventListener('click', () => this.openMyRatingsDrawer());

      document.getElementById('submitAllBtn').addEventListener('click', async () => {
        if (!this.requireAuth()) return;
        const ids = [], scores = [];
        Object.keys(this.rateSelections).forEach(id => {
          if (Object.hasOwn(this.rateSelections, id)) { ids.push(Number(id)); scores.push(this.rateSelections[id]); }
        });
        if (ids.length < 1) { UI.toast('请先至少为 1 部电影打分', 'warn'); return; }
        const btn = document.getElementById('submitAllBtn');
        btn.disabled = true;
        btn.textContent = '提交中…';
        try {
          const ratingResult = await Api.submitRatings(ids, scores);
          const box = document.createElement('div');
          box.className = 'rate-success-panel';
          box.innerHTML = `
            <div class="rate-success-panel-emoji">🎉</div>
            <h2>亲爱的用户：${UI.esc(user.username)}，祝贺评分成功！</h2>
            <p>您的偏好已记入数据库 personalratings 表，本次共提交 ${ids.length} 部电影</p>
            <button type="button" class="btn-gold lg" id="goRecFromRate">✨ 点击这里为您推荐电影</button>
            <div class="rate-success-panel-note">${Net.mode !== 'real' ? '提交后可查看演示推荐列表' : ratingResult.recommendation_refresh_queued ? '推荐结果正在后台更新，完成后打开推荐页即可查看' : '评分已保存，但刷新任务未提交'}</div>`;
          view.querySelector('.rate-footer').insertAdjacentElement('afterend', box);
          box.scrollIntoView({ behavior: 'smooth', block: 'center' });
          document.getElementById('goRecFromRate').addEventListener('click', () => { location.hash = '#/recommend'; });
        } catch (e) {
          UI.toast(e.detail || '评分提交失败', 'warn');
        }
        btn.disabled = false;
        btn.textContent = '提交评分';
      });
    },

    /* ================= 猜你喜欢（推荐结果） ================= */
    recCacheKey() {
      const user = Net.currentUser();
      return 'mrz_rec_cache_' + (user ? user.userid : 0);
    },
    saveRecCache(requestId, items) {
      try {
        sessionStorage.setItem(this.recCacheKey(), JSON.stringify({ request_id: requestId, items }));
      } catch (e) { /* 忽略容量限制 */ }
    },
    async enrichRecItems(items) {
      if (Net.mode !== 'real' || !items || !items.length) return items;
      return Promise.all(items.map(async it => {
        try {
          const d = await Api.movieDetail(it.movieid);
          const m = d.data;
          return Object.assign({}, it, {
            picture: m.picture, averating: m.averating, numrating: m.numrating,
            typelist: m.typelist, description: m.description, director: m.director,
            leadactors: m.leadactors, releasetime: m.releasetime
          });
        } catch (e) { return it; }
      }));
    },

    async loadRecommend() {
      const view = document.getElementById('view');
      const user = Net.currentUser();
      view.innerHTML = `
        <section class="page rec-page">
          <div class="rec-banner">
            <div>
              <h1 class="page-title">🎯 亲爱的用户：<b>${UI.esc(user ? user.username : '')}</b>，猜您喜欢的电影</h1>
              <div class="rec-badges">
                <span class="alg-badge"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M13 2 4.5 13.5H11L10 22l8.5-11.5H12Z"/></svg>ALS 个性化排序 · 最多 Top 20</span>
              </div>
            </div>
            <div class="rec-actions">
              <button type="button" class="btn-ghost" onclick="location.hash='#/rate'">🔄 重新打分微调口味</button>
              <button type="button" class="btn-ghost" onclick="location.hash='#/'">← 返回首页</button>
            </div>
          </div>
          <div id="recBody">${UI.skeletonCards(6)}</div>
        </section>`;

      const body = document.getElementById('recBody');

      /* 上次成功渲染的结果缓存：进出详情页/网络异常时兜底,内容不再消失 */
      let cached = null;
      try { cached = JSON.parse(sessionStorage.getItem(this.recCacheKey()) || 'null'); } catch (e) { cached = null; }

      let bag = null;
      let fetchFailed = false;
      try {
        bag = await Api.recommendResult();
      } catch (e) {
        fetchFailed = true;
      }

      const hasResult = !!(bag && Array.isArray(bag.items));
      let items = hasResult ? bag.items
        : (cached && cached.items && cached.items.length) ? cached.items : [];
      const usingCached = !hasResult;
      this.recRequestId = hasResult ? bag.request_id : (cached && cached.request_id) || null;
      if (hasResult) this.saveRecCache(this.recRequestId, items);
      const pendingRefreshIdForEmptyState = Net.mode === 'real'
        ? sessionStorage.getItem('recommendation_refresh_request_id') : null;

      /* 没有任何结果：空状态 + 自动触发一次生成,无需手动点按钮 */
      if (!items.length) {
        if (pendingRefreshIdForEmptyState) {
          body.innerHTML = `
            <div class="state-box rec-empty">
              <div class="state-ico">...</div>
              <div class="state-title">正在更新推荐</div>
              <div class="state-sub">评分已保存，正在为你准备新的推荐列表</div>
            </div>`;
          this.watchRecommendationRefresh(pendingRefreshIdForEmptyState, bag);
          return;
        }
        body.innerHTML = `
          <div class="state-box rec-empty">
            <div class="state-ico">🎯</div>
            <div class="state-title">正在为您准备推荐结果…</div>
            <div class="state-sub">${Net.mode === 'mock' ? '首次进入将自动生成推荐列表' : '系统正在读取离线 ALS 候选并更新您的推荐列表'}</div>
            <button type="button" class="btn-gold lg" id="recGenerateBtn">✨ 生成我的专属推荐</button>
          </div>`;
        document.getElementById('recGenerateBtn').addEventListener('click', () => this.runSparkFlow(body));
        if (!this.state.recAutoFired) {
          this.state.recAutoFired = true;
          setTimeout(() => this.runSparkFlow(body), 500);
        }
        return;
      }

      /* 真实模式：补拉海报/简介详情 */
      const renderedRequestId = this.recRequestId;
      items = await this.enrichRecItems(items);
      if (this.recRequestId !== renderedRequestId) return;
      this.saveRecCache(this.recRequestId, items);
      this.renderRecommendResult(body, items);
      if (usingCached) {
        UI.toast(fetchFailed ? '网络异常，当前显示最近一次推荐结果' : '当前显示最近一次推荐结果', 'warn');
      }

      /* 评分触发的后台刷新：不阻塞渲染,完成后自动更新视图 */
      const pendingRefreshId = Net.mode === 'real'
        ? sessionStorage.getItem('recommendation_refresh_request_id') : null;
      if (pendingRefreshId && this.recRequestId === pendingRefreshId) {
        sessionStorage.removeItem('recommendation_refresh_request_id');
      } else if (pendingRefreshId && this.recRequestId !== pendingRefreshId
        && !(this.state.recommendationRefresh
          && this.state.recommendationRefresh.requestId === pendingRefreshId)) {
        this.waitForRecommendationRequest(pendingRefreshId, bag).then(async newer => {
          if (newer && newer.items && newer.items.length && newer.request_id === pendingRefreshId) {
            sessionStorage.removeItem('recommendation_refresh_request_id');
            const enr = await this.enrichRecItems(newer.items);
            this.recRequestId = newer.request_id;
            this.saveRecCache(newer.request_id, enr);
            if (document.getElementById('recBody') === body) {
              this.renderRecommendResult(body, enr);
              UI.toast('推荐列表已更新 ✨', 'ok');
            }
          }
        });
      }
    },

    watchRecommendationRefresh(requestId, initialResult) {
      if (Net.mode !== 'real' || !requestId) return Promise.resolve(null);
      const active = this.state.recommendationRefresh;
      if (active && active.requestId === requestId) return active.promise;

      const refresh = { requestId, promise: null };
      this.state.recommendationRefresh = refresh;
      const isCurrent = () => this.state.recommendationRefresh === refresh
        && sessionStorage.getItem('recommendation_refresh_request_id') === requestId;
      refresh.promise = this.waitForRecommendationRequest(
        requestId, initialResult, 60000, isCurrent
      ).then(async result => {
        if (!result || result.request_id !== requestId || !isCurrent()) return null;
        const items = await this.enrichRecItems(result.items || []);
        if (!isCurrent()) return null;

        this.recRequestId = requestId;
        this.saveRecCache(requestId, items);
        const body = document.getElementById('recBody');
        if (this.state.view && this.state.view.name === 'recommend' && body) {
          sessionStorage.removeItem('recommendation_refresh_request_id');
          this.renderRecommendResult(body, items);
          UI.toast('推荐列表已更新', 'ok');
        }
        return result;
      }).catch(() => null).finally(() => {
        if (this.state.recommendationRefresh === refresh) {
          this.state.recommendationRefresh = null;
        }
      });
      return refresh.promise;
    },

    async waitForRecommendationRequest(requestId, initialResult, timeoutMs = 15000, shouldContinue = () => true) {
      let result = initialResult;
      const deadline = Date.now() + timeoutMs;
      while ((!result || result.request_id !== requestId)
        && Date.now() < deadline && shouldContinue()) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        try { result = await Api.recommendResult(); } catch (e) { /* Keep the last readable result. */ }
      }
      return result;
    },

    renderRecommendResult(body, items) {
      const renderedRequestId = this.recRequestId;
      const fmtScore = v => (v === null || v === undefined || isNaN(Number(v)) ? '—' : Number(v).toFixed(3));
      const top3 = items.slice(0, 3);
      const rest = items.slice(3);
      const featSlides = top3.map((it, i) => {
        const movie = this.resolveRecMovie(it);
        const zh = it.name_zh || it.moviename || '';
        const score = it.prediction_score == null ? null : Number(it.prediction_score);
        const source = it.recommendation_source === 'popular_fallback' ? '热门补位'
          : it.recommendation_source === 'legacy' ? '历史推荐' : 'ALS 个性化';
        const crew = movie && movie.director
          ? `<div class="feat-crew">导演：${UI.esc(movie.director)}${movie.leadactors ? ' · 主演：' + UI.esc(String(movie.leadactors).slice(0, 60)) : ''}</div>` : '';
        return `
          <div class="feat-slide ${i === 0 ? 'active' : ''}" data-i="${i}" data-id="${it.movieid}">
            <div class="feat-poster">${UI.posterImg(it.picture || (movie && movie.picture), zh, '')}</div>
            <div class="feat-info">
              <div class="feat-badges"><span class="feat-rank">TOP ${it.position}</span><span class="feat-alg">${source}</span></div>
              <h3 class="feat-name">${UI.esc(zh)}</h3>
              <div class="feat-en">${UI.esc(it.moviename || '')}</div>
              ${crew}
              <div class="feat-scores">
                <span class="feat-score">本列表排序分 <b>${fmtScore(score)}</b></span>
              </div>
              <p class="feat-desc">${UI.esc(movie ? (movie.tagline || (movie.description ? String(movie.description).slice(0, 120) + '…' : '暂无简介')) : '暂无简介')}</p>
              <div class="feat-actions">
                <button type="button" class="btn-primary" data-act="detail" data-id="${it.movieid}">查看详情</button>
                <button type="button" class="btn-ghost" data-act="not" data-id="${it.movieid}">不感兴趣</button>
              </div>
            </div>
          </div>`;
      }).join('');

      body.innerHTML = `
        <div class="rec-featured">
          <div class="rec-featured-head">
            <h2 class="section-title">Top 推荐焦点 · 为您高亮呈现</h2>
            <div class="rail-tools">
              <span class="rail-pager" id="featPager"><b>1</b> / ${top3.length}</span>
              <button type="button" class="rail-arrow" id="featPrev"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="m15 5-7 7 7 7"/></svg></button>
              <button type="button" class="rail-arrow" id="featNext"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 5 7 7-7 7"/></svg></button>
            </div>
          </div>
          <div class="feat-track" id="featTrack">${featSlides}</div>
        </div>
        <div class="rec-grid-head">
          <h2 class="section-title">完整 Top ${items.length} 推荐影片矩阵</h2>
          <button type="button" class="btn-ghost sm" id="recRegenBtn">🔄 换一批（重新训练 ALS）</button>
        </div>
        <div class="rec-grid" id="recGrid">
          ${items.map(it => {
            const zh = it.name_zh || it.moviename;
            const score = it.prediction_score == null ? null : Number(it.prediction_score);
            const source = it.recommendation_source === 'popular_fallback' ? '热门补位'
              : it.recommendation_source === 'legacy' ? '历史推荐' : 'ALS 个性化';
            return `
              <article class="rec-card" data-id="${it.movieid}" data-score="${score === null || isNaN(score) ? '' : score}">
                <div class="poster">
                  ${UI.posterImg(it.picture, zh, '')}
                  <span class="rank-badge r${Math.min(3, it.position)}">${it.position}</span>
                  <span class="rec-score-badge">${fmtScore(score)}<i>排序分</i></span>
                </div>
                <h3 class="mc-name">${UI.esc(zh)}</h3>
                <div class="mc-sub">${UI.esc(it.moviename || '')}</div>
                <div class="rec-match">${source} · 本列表排序分 ${fmtScore(score)}</div>
                <div class="rec-card-actions">
                  <button type="button" class="pa-btn primary" data-act="detail" data-id="${it.movieid}">查看详情</button>
                  <button type="button" class="pa-btn" data-act="not" data-id="${it.movieid}">不感兴趣</button>
                </div>
              </article>`;
          }).join('')}
        </div>`;

      /* 焦点走廊切换 */
      const featTrack = document.getElementById('featTrack');
      const featPager = document.getElementById('featPager');
      let fi = 0;
      const featGo = (i) => {
        fi = (i + top3.length) % top3.length;
        featTrack.querySelectorAll('.feat-slide').forEach((s, j) => s.classList.toggle('active', j === fi));
        featPager.innerHTML = `<b>${fi + 1}</b> / ${top3.length}`;
      };
      document.getElementById('featPrev').addEventListener('click', () => featGo(fi - 1));
      document.getElementById('featNext').addEventListener('click', () => featGo(fi + 1));

      /* 事件与交互 */
      body.querySelectorAll('[data-act="detail"]').forEach(b => b.addEventListener('click', async e => {
        e.stopPropagation();
        await this.trackRecEvent(b.dataset.id, 'click');
        location.hash = '#/movie/' + b.dataset.id;
      }));
      body.querySelectorAll('[data-act="not"]').forEach(b => b.addEventListener('click', async e => {
        e.stopPropagation();
        if (b.disabled) return;
        const id = Number(b.dataset.id);
        const card = b.closest('.rec-card') || b.closest('.feat-slide');
        if (card) card.style.display = 'none';
        this.trackRecEvent(id, 'not_interested').then(async refreshId => {
          if (!refreshId) return;
          const current = await Api.recommendResult().catch(() => null);
          const newer = await this.waitForRecommendationRequest(refreshId, current);
          if (!newer || newer.request_id !== refreshId || !newer.items || !newer.items.length) return;
          sessionStorage.removeItem('recommendation_refresh_request_id');
          const enriched = await this.enrichRecItems(newer.items);
          this.recRequestId = newer.request_id;
          this.saveRecCache(newer.request_id, enriched);
          if (document.getElementById('recBody') === body) {
            this.renderRecommendResult(body, enriched);
          }
        });
        UI.toast('已记录“不感兴趣”反馈', 'ok');
      }));
      body.querySelectorAll('.rec-card').forEach(c => c.addEventListener('click', async e => {
        if (e.target.closest('[data-act]')) return;
        await this.trackRecEvent(c.dataset.id, 'click');
        location.hash = '#/movie/' + c.dataset.id;
      }));

      document.getElementById('recRegenBtn').addEventListener('click', () => this.runSparkFlow(body, true, true));

      /* 曝光事件：进入可视区域后记录 */
      if (Net.mode === 'real' && this.recRequestId) {
        const obs = new IntersectionObserver(entries => {
          entries.forEach(en => {
            if (en.isIntersecting) {
              const id = Number(en.target.dataset.id);
              this.trackRecEvent(id, 'impression');
              obs.unobserve(en.target);
            }
          });
        }, { threshold: 0.4 });
        body.querySelectorAll('.rec-card').forEach(c => obs.observe(c));
        this.state.cleanup.push(() => obs.disconnect());
      }
    },

    resolveRecMovie(item) {
      if (window.MOCK_MOVIES) {
        const m = window.MOCK_MOVIES.find(x => x.movieid === Number(item.movieid));
        if (m) return m;
      }
      // 真实模式：推荐项已补拉详情（含 description/picture 字段）
      if (item && (item.description || item.picture || item.director)) return item;
      return null;
    },

    trackRecEvent(movieid, type) {
      if (!this.recRequestId) return Promise.resolve(null);
      return Api.recommendEvent(this.recRequestId, Number(movieid), type)
        .then(result => {
          if (!result || !result.recommendation_request_id) return null;
          sessionStorage.setItem(
            'recommendation_refresh_request_id', result.recommendation_request_id,
          );
          return result.recommendation_request_id;
        })
        .catch(() => null);
    },

    /* Spark 三步加载动效 + 生成推荐 */
    async runSparkFlow(bodyEl, reload, forceAls = false) {
      if (!this.requireAuth()) return;
      if (this.state.recommendationAlsJob) {
        UI.toast('已有推荐计算任务正在运行', 'warn');
        return;
      }
      this.state.recommendationAlsJob = true;
      const layer = document.getElementById('sparkLayer');
      const steps = layer.querySelectorAll('.spark-step');
      const bar = document.getElementById('sparkProgressBar');
      layer.hidden = false;
      const title = layer.querySelector('.spark-title');
      if (title) title.textContent = forceAls ? '正在重新训练 ALS 并生成新推荐' : '正在为您更新推荐列表';
      steps.forEach(s => s.classList.remove('done', 'active'));
      bar.style.width = '0%';

      const mark = (n, done) => {
        steps.forEach(s => {
          const k = Number(s.dataset.step);
          s.classList.toggle('active', k === n && !done);
          s.classList.toggle('done', k < n || done);
        });
      };
      mark(1, false);
      const t1 = 1400, t2 = 2000, t3 = 1400;
      const total = t1 + t2 + t3;
      const t0 = Date.now();
      const ticker = setInterval(() => {
        const el = Date.now() - t0;
        bar.style.width = Math.min(forceAls ? 92 : 100, el / total * 100) + '%';
      }, 50);

      /* 真实模式：并行调用生成接口 */
      let genError = null;
      let genResult = null;
      let genPromise = Promise.resolve();
      if (Net.mode === 'real') {
        const submit = forceAls
          ? Api.regenerateRecommendWithAls(this.recRequestId)
          : Api.generateRecommend();
        genPromise = submit.then(result => { genResult = result; })
          .catch(e => { genError = e; });
      } else {
        genPromise = Api.regenerateRecommendWithAls(this.recRequestId).then(result => { genResult = result; })
          .catch(e => { genError = e; });
      }

      if (!forceAls) {
        setTimeout(() => mark(2, false), t1);
        setTimeout(() => mark(3, false), t1 + t2);
      }
      const done = async () => {
        clearInterval(ticker);
        if (!forceAls) {
          bar.style.width = '100%';
          mark(4, true);
        }
        await genPromise;

        let taskStatus = null;
        if (!genError) {
          /* 提交成功（202）：轮询任务状态直到完成（动效保持显示） */
          if (genResult && genResult.task_id) {
            const step3 = layer.querySelector('.spark-step[data-step="3"] span:last-child');
            if (step3) step3.textContent = forceAls
              ? '正在训练全量 ALS 模型并生成您的新推荐…（任务 ' + genResult.task_id.slice(0, 8) + '）'
              : '正在从离线候选中生成 Top 20 推荐…（任务 ' + genResult.task_id.slice(0, 8) + '）';
            let state = null;
            const deadline = Date.now() + (forceAls ? 9 * 60 * 60 * 1000 : 90000);
            while (Date.now() < deadline) {
              try {
                const t = await Api.recommendTask(genResult.task_id);
                taskStatus = t;
                state = t.state;
                if (forceAls && t.progress && t.progress.phase === 'generating_recommendation') {
                  mark(3, false);
                } else if (forceAls) {
                  mark(2, false);
                }
                if (state === 'SUCCESS' || state === 'FAILURE') break;
              } catch (e) {
                /* 任务状态过期(404)时直接查结果 */
                break;
              }
              await new Promise(r => setTimeout(r, forceAls ? 5000 : 1500));
            }
            if (state === 'FAILURE') {
              UI.toast(forceAls ? 'ALS 训练或推荐生成失败，已保留当前推荐列表' : '推荐任务执行失败，请稍后重试', 'warn');
            }
            if (state === 'SUCCESS' && forceAls) {
              bar.style.width = '100%';
              mark(4, true);
            }
          }
        }

        if (forceAls && (genError || !taskStatus || taskStatus.state !== 'SUCCESS')) {
          await new Promise(r => setTimeout(r, 300));
          layer.hidden = true;
          this.state.recommendationAlsJob = false;
          if (genError) UI.toast(genError.detail || 'ALS 换批任务提交失败，当前列表已保留', 'warn');
          else if (!taskStatus || taskStatus.state !== 'FAILURE') UI.toast('ALS 任务未能确认完成，当前列表已保留', 'warn');
          return;
        }

        await new Promise(r => setTimeout(r, 500));
        layer.hidden = true;
        this.state.recommendationAlsJob = false;
        if (genError) {
          UI.toast(genError.detail || '推荐生成失败', 'warn');
          if (genError.status === 503) {
            UI.toast('推荐生成任务服务尚未配置（请启动 Redis 和 Celery Worker）', 'warn');
          }
        } else {
          UI.toast('Spark ALS 计算完成，正在为您呈现专属片单 ✨', 'ok');
        }
        if (bodyEl) {
          try {
            let bag = forceAls && taskStatus && taskStatus.result
              ? { request_id: taskStatus.result.request_id, items: taskStatus.result.items || [] }
              : await Api.recommendResult();
            if (genResult && genResult.request_id) {
              if (!forceAls) bag = await this.waitForRecommendationRequest(genResult.request_id, bag);
              if (bag && bag.request_id === genResult.request_id) {
                UI.toast('推荐列表已更新，正在为您呈现结果', 'ok');
              }
            }
            this.recRequestId = bag ? bag.request_id : null;
            let items = bag && bag.items ? bag.items : [];
            if (items.length) {
              items = await this.enrichRecItems(items);
              this.saveRecCache(this.recRequestId, items);
              this.renderRecommendResult(bodyEl, items);
            } else {
              /* 生成中:先尝试用缓存内容,避免页面空白 */
              let cached = null;
              try { cached = JSON.parse(sessionStorage.getItem(this.recCacheKey()) || 'null'); } catch (e) { cached = null; }
              if (cached && cached.items && cached.items.length) {
                this.recRequestId = cached.request_id || this.recRequestId;
                this.renderRecommendResult(bodyEl, cached.items);
                UI.toast('推荐任务已提交,当前先显示最近一次结果', 'warn');
              } else {
                bodyEl.innerHTML = `
                  <div class="state-box">
                    <div class="state-ico">🎯</div>
                    <div class="state-title">推荐任务已提交</div>
                    <div class="state-sub">${Net.mode === 'real' ? '后端任务队列尚未产出结果，请稍后刷新页面查看（或演示模式下自动生成）' : '暂时没有可展示的推荐结果'}</div>
                    <button type="button" class="btn-primary" onclick="location.reload()">刷新查看</button>
                  </div>`;
              }
            }
          } catch (e) {
            UI.toast('读取推荐结果失败：' + (e.detail || ''), 'warn');
          }
        }
      };
      setTimeout(done, forceAls ? 0 : total + 200);
    },

    /* ================= 全部影片（原高分口碑榜） ================= */
    async loadTop() {
      const view = document.getElementById('view');
      view.innerHTML = `
        <section class="page">
          <div class="page-head">
            <h1 class="page-title">🎬 全部影片</h1>
            <div class="page-sub">浏览数据库中全部影片,可按评分/热度/上映时间排序</div>
            <div class="sort-tabs" id="topSortTabs">
              <button type="button" class="sort-tab ${this.state.search.sort === 'rating' ? 'active' : ''}" data-sort="rating">评分最高</button>
              <button type="button" class="sort-tab ${this.state.search.sort === 'popularity' ? 'active' : ''}" data-sort="popularity">热度最高</button>
              <button type="button" class="sort-tab ${this.state.search.sort === 'release_time' ? 'active' : ''}" data-sort="release_time">最新上映</button>
            </div>
          </div>
          <div id="topGrid" class="movie-grid">${UI.skeletonCards(12)}</div>
          <div id="topPager" class="pager"></div>
        </section>`;
      document.getElementById('topSortTabs').querySelectorAll('.sort-tab').forEach(t => t.addEventListener('click', () => {
        this.state.search.sort = t.dataset.sort;
        this.state.topPage = 1;
        this.loadTop();
      }));

      const grid = document.getElementById('topGrid');
      const page = this.state.topPage || 1;
      try {
        const res = await Api.movies({
          sort_by: this.state.search.sort, order: 'desc',
          page, page_size: 24
        });
        const items = res.data.items || [];
        const total = res.data.total || 0;
        grid.innerHTML = items.length ? items.map(m => this.movieCard(m, {})).join('')
          : '<div class="state-box"><div class="state-ico">🎬</div><div class="state-title">暂无影片</div></div>';
        this.bindCardActions(grid);
        this.renderPager('topPager', total, 24, page, p => {
          this.state.topPage = p;
          this.loadTop();
          UI.scrollTop('smooth');
        });
      } catch (e) {
        grid.innerHTML = `<div class="state-box"><div class="state-ico">⚠️</div><div class="state-title">加载失败</div><div class="state-sub">${UI.esc(e.detail || '')}</div></div>`;
      }
    },

    /* ================= 热门影评 ================= */
    async loadReviews() {
      const view = document.getElementById('view');
      view.innerHTML = `
        <section class="page">
          <div class="page-head">
            <h1 class="page-title">💬 热门影评</h1>
            <div class="page-sub">默认展示全站热门影评(按点赞数排序),也可以搜索选择数据库中的任意电影查看其评论区</div>
          </div>
          <div class="review-picker">
            <span class="review-picker-label">🎬 按电影查看:</span>
            <div class="movie-combo" id="movieCombo">
              <input type="text" id="reviewMovieInput" placeholder="搜索电影名/导演/主演,例如 Shawshank" maxlength="100" autocomplete="off">
              <div class="movie-combo-list" id="movieComboList" hidden></div>
            </div>
            <button type="button" class="btn-ghost sm" id="reviewGoMovie">查看电影详情 »</button>
            <button type="button" class="btn-ghost sm active-mode" id="reviewPopularBtn">🔥 综合热门影评</button>
          </div>
          <div id="reviewsModeHint" class="page-sub" style="margin-top:10px"></div>
          <div id="reviewsList"></div>
          <div id="reviewsPager" class="pager"></div>
        </section>`;
      const list = document.getElementById('reviewsList');
      const comboList = document.getElementById('movieComboList');
      const movieInput = document.getElementById('reviewMovieInput');
      let selectedMovie = null;   // {movieid, label}
      let mode = 'popular';       // 'popular' | 'movie'

      const me = Net.currentUser();
      const myId = me ? Number(me.userid) : 0;

      /* 缓存键与读写(sessionStorage,本会话内秒开,后台静默刷新) */
      const cacheKey = (page) => 'mrz_reviews_' + (mode === 'popular' ? 'pop' : 'm' + selectedMovie.movieid) + '_p' + page;
      const readCache = (page) => {
        try {
          const v = JSON.parse(sessionStorage.getItem(cacheKey(page)) || 'null');
          return (v && Array.isArray(v.items)) ? v : null;
        } catch (e) { return null; }
      };
      const writeCache = (page, payload) => {
        try { sessionStorage.setItem(cacheKey(page), JSON.stringify(payload)); } catch (e) { /* noop */ }
      };

      /* 渲染评论列表(带点赞/删除/举报交互) */
      const paintComments = (items, total, page, fromCache) => {
        const hint = document.getElementById('reviewsModeHint');
        hint.innerHTML = (mode === 'popular'
          ? `🔥 全站热门影评 · 共 <b>${total}</b> 条(按点赞数排序)`
          : `🎬 《${UI.esc(selectedMovie ? selectedMovie.label : '')}》的评论 · 共 <b>${total}</b> 条`)
          + (fromCache ? ' <span class="ci-cache-note">· 已缓存,正在后台刷新…</span>' : '');
        list.innerHTML = items.length
          ? items.map(c => this.commentItemHtml(c, myId, true)).join('')
          : '<div class="rail-empty">暂无评论,去电影详情页写第一条短评吧</div>';
        list.querySelectorAll('.comment-item').forEach(item => {
          const id = Number(item.dataset.id);
          const movie = item.dataset.movie;
          item.addEventListener('click', e => {
            if (e.target.closest('[data-act]') || e.target.closest('.ci-movie-link')) return;
            if (movie) location.hash = '#/movie/' + movie;
          });
          item.querySelector('[data-act="like"]').addEventListener('click', async e => {
            e.stopPropagation();
            if (!this.requireAuth()) return;
            try {
              const r = await Api.toggleCommentLike(id);
              UI.toast((r && r.data && r.data.liked) ? '已点赞 👍' : '已取消点赞');
              renderComments(page, true);
            } catch (err) {
              UI.toast(err.detail || '操作失败', 'warn');
            }
          });
          const delBtn = item.querySelector('[data-act="delete"]');
          if (delBtn) delBtn.addEventListener('click', async e => {
            e.stopPropagation();
            if (!window.confirm('确定删除这条评论吗？')) return;
            try {
              await Api.deleteComment(id);
              UI.toast('评论已删除', 'ok');
              renderComments(page, true);
            } catch (err) {
              UI.toast(err.detail || '删除失败', 'warn');
            }
          });
          const repBtn = item.querySelector('[data-act="report"]');
          if (repBtn) repBtn.addEventListener('click', e => {
            e.stopPropagation();
            this.openReportModal(id);
          });
        });
        this.renderPager('reviewsPager', total, 10, page, p => {
          renderComments(p);
          UI.scrollTop('smooth');
        });
      };

      const renderComments = async (page, forceRefresh) => {
        const cached = forceRefresh ? null : readCache(page);
        if (cached) {
          /* 先用缓存秒开,再后台静默刷新 */
          paintComments(cached.items, cached.total, page, true);
        } else {
          list.innerHTML = '<div class="sk-line w80"></div><div class="sk-line w60"></div>'.repeat(2);
        }
        try {
          const res = mode === 'popular'
            ? await Api.popularComments({ page, page_size: 10 })
            : await Api.comments(selectedMovie.movieid, { page, page_size: 10 });
          const items = (res.data && res.data.items) || [];
          const total = (res.data && res.data.total) || 0;
          writeCache(page, { items, total });
          paintComments(items, total, page, false);
        } catch (e) {
          if (cached) {
            /* 后台刷新失败:保留缓存内容,提示离线 */
            const hint = document.getElementById('reviewsModeHint');
            hint.innerHTML += ' <span class="ci-cache-note">· 刷新失败,展示缓存内容</span>';
          } else {
            list.innerHTML = `<div class="state-box"><div class="state-ico">⚠️</div><div class="state-title">评论加载失败</div><div class="state-sub">${UI.esc(e.detail || '')}</div></div>`;
          }
        }
      };

      /* 电影搜索联想(覆盖数据库所有电影资源) */
      const doSearch = UI.debounce(async () => {
        const q = movieInput.value.trim();
        if (!q) { comboList.hidden = true; return; }
        try {
          const res = await Api.movies({ q, sort_by: 'popularity', order: 'desc', page: 1, page_size: 15 });
          const items = res.data.items || [];
          comboList.innerHTML = items.length
            ? items.map(m => {
              const zh = m.name_zh || m.moviename || '';
              const sub = m.name_zh && m.moviename ? ' · ' + UI.esc(m.moviename) : '';
              return `<div class="combo-item" data-id="${m.movieid}" data-label="${UI.esc(zh)}">${UI.esc(zh)}${sub}</div>`;
            }).join('')
            : '<div class="combo-empty">没有匹配的影片</div>';
          comboList.hidden = false;
        } catch (e) {
          comboList.hidden = true;
        }
      }, 300);
      movieInput.addEventListener('input', doSearch);
      movieInput.addEventListener('focus', doSearch);
      comboList.addEventListener('click', e => {
        const item = e.target.closest('.combo-item');
        if (!item) return;
        selectedMovie = { movieid: Number(item.dataset.id), label: item.dataset.label };
        movieInput.value = item.dataset.label;
        comboList.hidden = true;
        mode = 'movie';
        document.getElementById('reviewPopularBtn').classList.remove('active-mode');
        renderComments(1);
      });
      document.addEventListener('click', e => {
        if (!e.target.closest('.movie-combo')) comboList.hidden = true;
      });

      document.getElementById('reviewGoMovie').addEventListener('click', () => {
        if (selectedMovie) location.hash = '#/movie/' + selectedMovie.movieid;
        else UI.toast('先搜索并选择一部电影', 'warn');
      });
      document.getElementById('reviewPopularBtn').addEventListener('click', () => {
        mode = 'popular';
        selectedMovie = null;
        movieInput.value = '';
        comboList.hidden = true;
        document.getElementById('reviewPopularBtn').classList.add('active-mode');
        renderComments(1);
      });

      /* 默认:综合热门影评 */
      await renderComments(1);
    },

    /* ================= 我的评分 ================= */
    async loadMyRatings() {
      const view = document.getElementById('view');
      view.innerHTML = `
        <section class="page">
          <div class="page-head">
            <h1 class="page-title">🎞️ 我的评分</h1>
            <div class="page-sub">这些评分将用于 Spark ALS 模型训练 · 点击星星可修改评分</div>
          </div>
          <div id="myRatingsList"></div>
          <div id="myRatingsPager" class="pager"></div>
        </section>`;
      const list = document.getElementById('myRatingsList');
      await this.loadMyRatingsPage(1, list);
    },

    async loadMyRatingsPage(page, list) {
      list.innerHTML = UI.skeletonCards(6);
      try {
        const res = await Api.myRatings({ page, page_size: 20 });
        const items = res.data.items || [];
        const total = res.data.total || 0;
        if (!items.length) {
          list.innerHTML = `
            <div class="state-box">
              <div class="state-ico">⭐</div>
              <div class="state-title">还没有评分记录</div>
              <div class="state-sub">去给喜欢的电影打分，开启您的专属推荐之旅</div>
              <button type="button" class="btn-primary" onclick="location.hash='#/rate'">立即参与打分</button>
            </div>`;
          return;
        }
        list.innerHTML = items.map(r => {
          const zh = r.name_zh || r.moviename || '';
          return `
            <div class="myrate-row clickable-row" data-id="${r.movieid}">
              ${UI.posterImg(r.picture, zh, 'myrate-poster')}
              <div class="myrate-info">
                <div class="myrate-name">${UI.esc(zh)}</div>
                <div class="myrate-sub">评分于 ${UI.esc(UI.fmtTime(r.rated_at))} · 评分 ID ${UI.esc(r.ratingid)} · 点击星星即可重新评分</div>
              </div>
              <div class="myrate-stars"></div>
              <div class="myrate-score">${UI.fmtRating(r.rating)}<i>分</i></div>
              <button type="button" class="myrate-view btn-ghost sm" data-id="${r.movieid}">查看详情 »</button>
            </div>`;
        }).join('');

        list.querySelectorAll('.myrate-row').forEach(row => {
          const id = Number(row.dataset.id);
          const item = items.find(x => Number(x.movieid) === id);
          const starsWrap = row.querySelector('.myrate-stars');
          let sel = Number(item.rating);
          /* 点星星 → 立即保存(实时更新评分,支持重新评分) */
          const saveRating = async (v) => {
            if (v === null) { UI.toast('请先选择 1-5 分', 'warn'); return; }
            try {
              const ratingResult = await Api.submitRatings([id], [v]);
              row.querySelector('.myrate-score').innerHTML = UI.fmtRating(v) + '<i>分</i>';
              row.querySelector('.myrate-sub').textContent = '评分已更新于刚才 · 点击星星可再次重新评分';
              UI.toast(Net.mode !== 'real' ? '评分已实时更新' : ratingResult.recommendation_refresh_queued ? '评分已实时更新，推荐正在后台刷新' : '评分已更新，推荐刷新任务未提交', 'ok');
            } catch (e) {
              UI.toast(e.detail || '更新失败', 'warn');
            }
          };
          const widget = this.buildStarsInput(sel, v => { sel = v; saveRating(v); }, false);
          starsWrap.appendChild(widget);
          /* 点击整行(除按钮/星星外)→ 查看电影详情 */
          row.addEventListener('click', e => {
            if (e.target.closest('.si-star') || e.target.closest('[data-act]')) return;
            location.hash = '#/movie/' + id;
          });
          row.querySelector('.myrate-view').addEventListener('click', () => {
            location.hash = '#/movie/' + id;
          });
        });
        this.renderPager('myRatingsPager', total, 20, page, p => {
          this.loadMyRatingsPage(p, list);
          UI.scrollTop('smooth');
        });
      } catch (e) {
        list.innerHTML = `<div class="state-box"><div class="state-ico">⚠️</div><div class="state-title">加载失败</div><div class="state-sub">${UI.esc(e.detail || '')}</div></div>`;
      }
    },

    /* ================= 我的收藏 ================= */
    async loadMyFavorites() {
      const view = document.getElementById('view');
      view.innerHTML = `
        <section class="page">
          <div class="page-head">
            <h1 class="page-title">❤️ 我的收藏</h1>
            <div class="sort-tabs" id="favTabs">
              <button type="button" class="sort-tab active" data-status="">全部</button>
              <button type="button" class="sort-tab" data-status="want_to_watch">想看</button>
              <button type="button" class="sort-tab" data-status="watched">已看</button>
            </div>
          </div>
          <div id="favGrid" class="movie-grid">${UI.skeletonCards(8)}</div>
        </section>`;

      let status = '';
      const grid = document.getElementById('favGrid');
      const self = this;
      const load = async () => {
        grid.innerHTML = UI.skeletonCards(8);
        try {
          const res = await Api.myFavorites({ status: status || undefined, page: 1, page_size: 50 });
          let items = res.data.items || [];
          if (!items.length) {
            grid.innerHTML = `
              <div class="state-box">
                <div class="state-ico">❤️</div>
                <div class="state-title">${status ? '该分类下暂无收藏' : '还没有收藏任何电影'}</div>
                <div class="state-sub">在电影详情页点击「想看」或「看过」即可收藏</div>
                <button type="button" class="btn-primary" onclick="location.hash='#/'">去逛逛首页</button>
              </div>`;
            return;
          }
          /* 真实接口收藏项不含评分:补拉电影详情,把数据库评分实时显示出来 */
          if (Net.mode === 'real') {
            items = await Promise.all(items.map(async f => {
              try {
                const d = await Api.movieDetail(f.movieid);
                const m = d.data;
                return Object.assign({}, f, { averating: m.averating, numrating: m.numrating, typelist: m.typelist });
              } catch (e) {
                return f;
              }
            }));
          }
          grid.innerHTML = items.map(f => {
            const zh = f.name_zh || f.moviename || '';
            const isWant = f.status === 'want_to_watch';
            return `
              <article class="movie-card" data-id="${f.movieid}">
                <div class="poster">
                  ${UI.posterImg(f.picture, zh, '')}
                  <span class="poster-badge ${isWant ? 'green' : 'gold'}">${isWant ? '想看' : '已看'}</span>
                  ${f.averating != null && !isNaN(Number(f.averating)) ? `<span class="poster-score">${UI.fmtRating(f.averating)}</span>` : ''}
                  <div class="poster-shade"></div>
                  <div class="poster-actions">
                    <button type="button" class="pa-btn primary" data-act="detail">查看详情</button>
                    <button type="button" class="pa-btn" data-act="toggle">${isWant ? '标记已看' : '标记想看'}</button>
                  </div>
                </div>
                <div class="mc-info">
                  <h3 class="mc-name">${UI.esc(zh)}</h3>
                  <div class="mc-sub">${UI.esc(UI.fmtTime(f.updated_at) || '')}</div>
                  <div class="mc-rating">${UI.starsHtml(f.averating)}<span class="mc-score">${UI.fmtRating(f.averating)}</span></div>
                </div>
              </article>`;
          }).join('');
          grid.querySelectorAll('.movie-card').forEach(card => {
            const id = Number(card.dataset.id);
            const item = items.find(x => Number(x.movieid) === id);
            card.addEventListener('click', e => {
              if (e.target.closest('[data-act]')) return;
              location.hash = '#/movie/' + id;
            });
            const dBtn = card.querySelector('[data-act="detail"]');
            if (dBtn) dBtn.addEventListener('click', () => { location.hash = '#/movie/' + id; });
            const tBtn = card.querySelector('[data-act="toggle"]');
            if (tBtn) tBtn.addEventListener('click', async () => {
              const next = item.status === 'want_to_watch' ? 'watched' : 'want_to_watch';
              try {
                const r = await Api.toggleFavorite(id, next);
                UI.toast(r.action === 'remove' ? '已取消收藏' : '已标记为「' + (next === 'watched' ? '已看' : '想看') + '」', 'ok');
                load();
              } catch (e) {
                UI.toast(e.detail || '操作失败', 'warn');
              }
            });
          });
        } catch (e) {
          grid.innerHTML = `<div class="state-box"><div class="state-ico">⚠️</div><div class="state-title">加载失败</div><div class="state-sub">${UI.esc(e.detail || '')}</div></div>`;
        }
      };

      document.getElementById('favTabs').querySelectorAll('.sort-tab').forEach(t => t.addEventListener('click', () => {
        document.querySelectorAll('#favTabs .sort-tab').forEach(x => x.classList.remove('active'));
        t.classList.add('active');
        status = t.dataset.status;
        load();
      }));
      await load();
    },

    /* ================= 我的评论 ================= */
    async loadMyComments() {
      const view = document.getElementById('view');
      view.innerHTML = `
        <section class="page">
          <div class="page-head">
            <h1 class="page-title">💬 我的评论</h1>
            <div class="page-sub">这里可以看到你发表过的所有短评,可删除自己的评论</div>
          </div>
          <div id="myCommentsList"></div>
          <div id="myCommentsPager" class="pager"></div>
        </section>`;
      const list = document.getElementById('myCommentsList');
      await this.renderMyCommentsPage(1, list);
    },

    async renderMyCommentsPage(page, list) {
      list.innerHTML = '<div class="sk-line w80"></div><div class="sk-line w60"></div>'.repeat(3);
      try {
        const res = await Api.myComments({ page, page_size: 20 });
        const items = (res.data && res.data.items) || [];
        const total = (res.data && res.data.total) || 0;
        if (!items.length) {
          list.innerHTML = `
            <div class="state-box">
              <div class="state-ico">💬</div>
              <div class="state-title">还没有发表过评论</div>
              <div class="state-sub">去电影详情页写一条短评吧</div>
              <button type="button" class="btn-primary" onclick="location.hash='#/'">去逛逛首页</button>
            </div>`;
          return;
        }
        list.innerHTML = items.map(c => {
          const zh = c.name_zh || c.moviename || '';
          return `
            <article class="mycomment-row" data-movie="${c.movieid}">
              ${UI.posterImg(c.picture, zh, 'mycomment-poster')}
              <div class="mycomment-body">
                <div class="mycomment-head">
                  <span class="mycomment-movie">《${UI.esc(zh)}》</span>
                  <span class="mycomment-time">${UI.esc(UI.fmtTime(c.created_at))}</span>
                  ${c.moderation_status === 'review_pending' ? '<span class="ci-pending">审核中</span>' : ''}
                </div>
                <p class="mycomment-content">${UI.esc(c.content)}</p>
              </div>
              <div class="mycomment-actions">
                <button type="button" class="btn-ghost sm" data-act="movie">查看电影</button>
                <button type="button" class="btn-ghost sm danger-btn" data-act="delete" data-id="${c.commentid}">删除</button>
              </div>
            </article>`;
        }).join('');

        list.querySelectorAll('.mycomment-row').forEach(row => {
          row.addEventListener('click', e => {
            if (e.target.closest('[data-act]')) return;
            location.hash = '#/movie/' + row.dataset.movie;
          });
          const mvBtn = row.querySelector('[data-act="movie"]');
          if (mvBtn) mvBtn.addEventListener('click', () => { location.hash = '#/movie/' + row.dataset.movie; });
          const delBtn = row.querySelector('[data-act="delete"]');
          if (delBtn) delBtn.addEventListener('click', async e => {
            e.stopPropagation();
            if (!window.confirm('确定删除这条评论吗？')) return;
            try {
              await Api.deleteComment(Number(delBtn.dataset.id));
              UI.toast('评论已删除', 'ok');
              this.renderMyCommentsPage(page, list);
            } catch (err) {
              UI.toast(err.detail || '删除失败', 'warn');
            }
          });
        });

        this.renderPager('myCommentsPager', total, 20, page, p => {
          this.renderMyCommentsPage(p, list);
          UI.scrollTop('smooth');
        });
      } catch (e) {
        list.innerHTML = `<div class="state-box"><div class="state-ico">⚠️</div><div class="state-title">加载失败</div><div class="state-sub">${UI.esc(e.detail || '')}</div></div>`;
      }
    },

    /* ================= 用户反馈(搜不到电影) ================= */
    openFeedbackForm() {
      this.openGeneric(`
        <h3 class="g-title">📮 向管理员反馈缺失电影</h3>
        <form id="feedbackForm" class="g-form">
          <label class="g-field"><span>电影名称 / 关键词 *</span><input type="text" id="fbMoviename" placeholder="例如:流浪地球" maxlength="500"></label>
          <label class="g-field"><span>补充说明(年份/导演/主演等,选填)</span><textarea id="fbNote" rows="3" maxlength="1000" placeholder="例如:2019 年上映,导演郭帆,主演吴京"></textarea></label>
          <div class="g-field"><span style="color:var(--text3);font-size:11.5px">管理员核实后会将影片补录到数据库,处理结果可在「我的反馈」中查看</span></div>
          <div class="g-actions">
            <button type="button" class="btn-ghost" id="fbCancel">取消</button>
            <button type="submit" class="btn-primary">提交反馈</button>
          </div>
        </form>`);
      document.getElementById('fbCancel').addEventListener('click', () => this.closeGeneric());
      document.getElementById('feedbackForm').addEventListener('submit', async e => {
        e.preventDefault();
        const moviename = document.getElementById('fbMoviename').value.trim();
        const note = document.getElementById('fbNote').value.trim();
        if (!moviename) { UI.toast('请填写电影名称或关键词', 'warn'); return; }
        try {
          await Api.createFeedback(moviename, note || null);
          this.closeGeneric();
          UI.toast('反馈已提交,管理员核实后将尽快补录影片', 'ok');
        } catch (err) {
          UI.toast(err.detail || '反馈提交失败', 'warn');
        }
      });
    },

    /* ================= 管理员页面 ================= */
    async loadAdmin() {
      const view = document.getElementById('view');
      view.innerHTML = `
        <section class="page admin-page">
          <div class="page-head">
            <h1 class="page-title">🛠 管理后台</h1>
            <div class="page-sub">管理员登录后可上传电影、处理用户反馈</div>
          </div>
          <div id="adminBody"></div>
        </section>`;
      const body = document.getElementById('adminBody');
      await this.renderAdminBody(body);
    },

    async renderAdminBody(body) {
      const ApiAdmin = window.ApiAdmin;
      const admin = Net.adminUser();

      /* 未登录：登录面板 + 首次初始化 */
      if (!Net.isAdmin() || !admin) {
        body.innerHTML = `
          <div class="admin-grid">
            <div class="admin-card">
              <h3 class="admin-card-title">管理员登录</h3>
              <form id="adminLoginForm" class="g-form">
                <label class="g-field"><span>管理员账号</span><input type="text" id="adUsername" placeholder="例如: admin"></label>
                <label class="g-field"><span>密码</span><input type="password" id="adPassword" placeholder="请输入管理员密码"></label>
                <div class="g-actions">
                  <button type="submit" class="btn-primary">登录后台</button>
                </div>
              </form>
            </div>
            <div class="admin-card">
              <h3 class="admin-card-title">首次使用 · 初始化管理员</h3>
              <form id="adminInitForm" class="g-form">
                <label class="g-field"><span>Bootstrap Token(见后端 .env 的 ADMIN_BOOTSTRAP_TOKEN)</span><input type="text" id="adBootstrap" placeholder="粘贴初始化令牌"></label>
                <label class="g-field"><span>新管理员账号</span><input type="text" id="adNewName" placeholder="例如: admin"></label>
                <label class="g-field"><span>密码(8位以上,含字母和数字)</span><input type="password" id="adNewPwd" placeholder="例如: Admin1234"></label>
                <label class="g-field"><span>角色</span>
                  <select id="adNewRole"><option value="admin">普通管理员</option><option value="superadmin" selected>超级管理员</option></select>
                </label>
                <div class="g-actions">
                  <button type="submit" class="btn-primary">初始化管理员</button>
                </div>
              </form>
            </div>
          </div>`;

        document.getElementById('adminLoginForm').addEventListener('submit', async e => {
          e.preventDefault();
          const username = document.getElementById('adUsername').value.trim();
          const password = document.getElementById('adPassword').value;
          if (!username || !password) { UI.toast('请输入账号和密码', 'warn'); return; }
          try {
            const res = await ApiAdmin.login(username, password);
            const data = res.data || res;
            Net.setAdminToken(data.access_token);
            Net.setAdminUser({ adminid: data.adminid, username, role: data.role });
            UI.toast('管理员登录成功', 'ok');
            await this.renderAdminBody(body);
          } catch (err) {
            UI.toast(err.detail || '登录失败', 'warn');
          }
        });

        document.getElementById('adminInitForm').addEventListener('submit', async e => {
          e.preventDefault();
          const bootstrap = document.getElementById('adBootstrap').value.trim();
          const username = document.getElementById('adNewName').value.trim();
          const password = document.getElementById('adNewPwd').value;
          const role = document.getElementById('adNewRole').value;
          if (!bootstrap) { UI.toast('请粘贴 Bootstrap Token(后端 .env 中的 ADMIN_BOOTSTRAP_TOKEN)', 'warn'); return; }
          if (!username || !password) { UI.toast('请填写账号和密码', 'warn'); return; }
          try {
            const res = await ApiAdmin.bootstrapRegister(bootstrap, { username, password, role });
            UI.toast('管理员创建成功,请使用新账号登录', 'ok');
            document.getElementById('adUsername').value = username;
            document.getElementById('adPassword').value = '';
            const data = res.data || {};
            if (data.username) {
              const loginRes = await ApiAdmin.login(username, password);
              const d2 = loginRes.data || loginRes;
              Net.setAdminToken(d2.access_token);
              Net.setAdminUser({ adminid: d2.adminid, username, role: d2.role });
              await this.renderAdminBody(body);
            }
          } catch (err) {
            UI.toast(err.detail || '初始化失败(请确认 Token 与后端 .env 一致)', 'warn');
          }
        });
        return;
      }

      /* 已登录:标签页式管理后台 */
      const cats = this.state.categories || [];
      const isSuper = admin.role === 'superadmin';
      const tabs = [
        { key: 'movie', label: '📤 上传电影' },
        { key: 'feedback', label: '📮 反馈处理', adminOnly: true },
        { key: 'reports', label: '🚨 举报审核' },
        { key: 'users', label: '👥 用户管理', super: true },
        { key: 'accounts', label: '🛡 管理员账号', super: true },
        { key: 'logs', label: '📜 操作日志', super: true }
      ].filter(t => (t.super ? isSuper : true) && (t.adminOnly ? !isSuper : true));
      body.innerHTML = `
        <div class="admin-topbar">
          <span class="admin-who">当前管理员:<b>${UI.esc(admin.username)}</b>(${isSuper ? '超级管理员' : '管理员'})</span>
          <button type="button" class="btn-ghost sm" id="adLogout">退出登录</button>
        </div>
        <div class="admin-tabs" id="adminTabs">
          ${tabs.map(t => `<button type="button" class="admin-tab-btn" data-tab="${t.key}">${t.label}</button>`).join('')}
        </div>
        <div id="adminPanel"></div>`;
      const panel = document.getElementById('adminPanel');

      document.getElementById('adLogout').addEventListener('click', async () => {
        try { await ApiAdmin.logout(); } catch (e) { /* noop */ }
        Net.clearAdminSession();
        UI.toast('已退出管理后台');
        await this.renderAdminBody(body);
      });

      /* ---------- 面板:上传电影 ---------- */
      const renderMovieTab = () => {
        panel.innerHTML = `
          <div class="admin-card">
            <h3 class="admin-card-title">📤 上传电影</h3>
            <form id="movieUploadForm" class="g-form">
              <div class="g-two-col">
                <label class="g-field"><span>电影 ID *(正整数,数据库主键)</span><input type="number" id="mvId" min="1" placeholder="例如: 185000"></label>
                <label class="g-field"><span>电影名称 *</span><input type="text" id="mvName" maxlength="1000" placeholder="例如: 流浪地球 / The Wandering Earth (2019)"></label>
              </div>
              <div class="g-two-col">
                <label class="g-field"><span>上映日期</span><input type="date" id="mvDate"></label>
                <label class="g-field"><span>导演</span><input type="text" id="mvDirector" maxlength="1000"></label>
              </div>
              <label class="g-field"><span>主演(逗号分隔)</span><input type="text" id="mvActors" maxlength="1000"></label>
              <label class="g-field"><span>海报图片 URL</span><input type="text" id="mvPicture" maxlength="1000" placeholder="http://image.tmdb.org/t/p/w185/xxx.jpg"></label>
              <label class="g-field"><span>剧情简介</span><textarea id="mvDesc" rows="3" maxlength="1000"></textarea></label>
              <label class="g-field"><span>类型(逗号分隔,如 Drama,Sci-Fi)</span><input type="text" id="mvTypes" maxlength="255" placeholder="Drama,Science Fiction"></label>
              <label class="g-field"><span>关联分类(可多选)</span>
                <div class="cat-check-list" id="mvCats"></div>
              </label>
              <div class="g-actions">
                <button type="submit" class="btn-primary">上传电影</button>
              </div>
            </form>
          </div>`;
        const catBox = document.getElementById('mvCats');
        catBox.innerHTML = cats.map(c => `
          <label class="cat-check"><input type="checkbox" value="${c.categoryid}">${UI.esc(this.catLabel(c))}</label>`).join('');
        document.getElementById('movieUploadForm').addEventListener('submit', async e => {
          e.preventDefault();
          const movieid = Number(document.getElementById('mvId').value);
          const moviename = document.getElementById('mvName').value.trim();
          if (!movieid || movieid <= 0) { UI.toast('请填写正整数电影 ID', 'warn'); return; }
          if (!moviename) { UI.toast('请填写电影名称', 'warn'); return; }
          const category_ids = Array.from(catBox.querySelectorAll('input:checked')).map(x => Number(x.value));
          const payload = {
            movieid,
            moviename,
            releasetime: document.getElementById('mvDate').value || null,
            director: document.getElementById('mvDirector').value.trim() || null,
            leadactors: document.getElementById('mvActors').value.trim() || null,
            picture: document.getElementById('mvPicture').value.trim() || null,
            description: document.getElementById('mvDesc').value.trim() || null,
            typelist: document.getElementById('mvTypes').value.trim() || null,
            category_ids
          };
          try {
            await ApiAdmin.createMovie(payload);
            UI.toast('电影上传成功 🎬', 'ok');
            document.getElementById('movieUploadForm').reset();
          } catch (err) {
            UI.toast(err.detail || '上传失败', 'warn');
          }
        });
      };

      /* ---------- 面板:反馈处理 ---------- */
      const renderFeedbackTab = () => {
        panel.innerHTML = `
          <div class="admin-card">
            <h3 class="admin-card-title">📮 用户反馈
              <span class="admin-tab" data-status="pending">待处理</span>
              <span class="admin-tab" data-status="resolved">已处理</span>
            </h3>
            <div id="fbList"></div>
          </div>`;
        let fbStatus = 'pending';
        const fbList = document.getElementById('fbList');
        const loadFb = async () => {
          fbList.innerHTML = '<div class="sk-line w80"></div><div class="sk-line w60"></div>'.repeat(2);
          try {
            const res = await ApiAdmin.feedbackList({ status: fbStatus, page: 1, page_size: 50 });
            const items = (res.data && res.data.items) || [];
            fbList.innerHTML = items.length ? items.map(f => `
              <div class="fb-item">
                <div class="fb-head">
                  <span class="fb-movie">🎬 ${UI.esc(f.moviename)}</span>
                  <span class="fb-status ${f.status === 'resolved' ? 'resolved' : ''}">${f.status === 'resolved' ? '已处理' : '待处理'}</span>
                </div>
                ${f.note ? `<div class="fb-note">${UI.esc(f.note)}</div>` : ''}
                <div class="fb-meta">来自 <b>${UI.esc(f.username || '用户' + f.userid)}</b> · ${UI.esc(UI.fmtTime(f.created_at))}</div>
                ${f.status === 'pending' ? `<button type="button" class="btn-primary sm" data-act="resolve" data-id="${f.feedbackid}">标记已处理</button>` : ''}
              </div>`).join('')
              : '<div class="rail-empty">暂无反馈</div>';
            fbList.querySelectorAll('[data-act="resolve"]').forEach(b => b.addEventListener('click', async () => {
              try {
                await ApiAdmin.feedbackResolve(Number(b.dataset.id), 'resolved');
                UI.toast('已标记为处理完成', 'ok');
                loadFb();
              } catch (err) {
                UI.toast(err.detail || '操作失败', 'warn');
              }
            }));
          } catch (err) {
            fbList.innerHTML = `<div class="rail-empty">${UI.esc(err.detail || '反馈加载失败')}</div>`;
          }
        };
        panel.querySelectorAll('.admin-tab').forEach(t => t.addEventListener('click', () => {
          panel.querySelectorAll('.admin-tab').forEach(x => x.classList.toggle('active', x === t));
          fbStatus = t.dataset.status;
          loadFb();
        }));
        panel.querySelector('.admin-tab[data-status="pending"]').classList.add('active');
        loadFb();
      };

      /* ---------- 面板:举报审核 ---------- */
      const renderReportsTab = () => {
        const reasonLabel = { abuse: '恶意攻击', insult: '侮辱性言论', harmful: '传播不良信息', commercial: '过度商业推广', ad: '广告', other: '其他' };
        panel.innerHTML = `
          <div class="admin-card">
            <h3 class="admin-card-title">🚨 评论举报审核
              <span class="admin-tab" data-status="pending">待处理</span>
              <span class="admin-tab" data-status="accepted">已通过</span>
              <span class="admin-tab" data-status="rejected">已驳回</span>
            </h3>
            <div id="rpList"></div>
          </div>`;
        let rpStatus = 'pending';
        const rpList = document.getElementById('rpList');
        const loadRp = async () => {
          rpList.innerHTML = '<div class="sk-line w80"></div><div class="sk-line w60"></div>'.repeat(2);
          try {
            const res = await ApiAdmin.reportsList({ status: rpStatus, page: 1, page_size: 50 });
            const items = (res.data && res.data.items) || [];
            rpList.innerHTML = items.length ? items.map(r => `
              <div class="fb-item">
                <div class="fb-head">
                  <span class="fb-movie">举报 #${r.reportid} · 评论 #${r.comment_id}</span>
                  <span class="fb-status ${r.status === 'pending' ? '' : r.status === 'accepted' ? 'resolved' : 'resolved'}">${r.status === 'pending' ? '待处理' : r.status === 'accepted' ? '已通过' : '已驳回'}</span>
                </div>
                <div class="fb-note">原因:<b>${UI.esc(reasonLabel[r.reason_code] || r.reason_code)}</b>${r.reason_detail ? ' · ' + UI.esc(r.reason_detail) : ''}</div>
                <div class="fb-meta">举报人 #${r.reporter_id} · ${UI.esc(UI.fmtTime(r.created_at))}</div>
                ${r.status === 'pending' ? `
                  <div class="g-actions" style="margin-top:8px">
                    <button type="button" class="btn-primary sm" data-act="accept" data-id="${r.reportid}">通过(隐藏评论)</button>
                    <button type="button" class="btn-ghost sm" data-act="reject" data-id="${r.reportid}">驳回(恢复评论)</button>
                    <button type="button" class="btn-ghost sm danger-btn" data-act="delc" data-cid="${r.comment_id}">直接删除评论</button>
                  </div>` : ''}
              </div>`).join('')
              : '<div class="rail-empty">暂无举报</div>';
            const decide = async (reportid, status) => {
              try {
                await ApiAdmin.reportDecide(Number(reportid), status);
                UI.toast(status === 'accepted' ? '已通过,评论已隐藏' : '已驳回,评论已恢复', 'ok');
                loadRp();
              } catch (err) {
                UI.toast(err.detail || '处理失败', 'warn');
              }
            };
            rpList.querySelectorAll('[data-act="accept"]').forEach(b => b.addEventListener('click', () => decide(b.dataset.id, 'accepted')));
            rpList.querySelectorAll('[data-act="reject"]').forEach(b => b.addEventListener('click', () => decide(b.dataset.id, 'rejected')));
            rpList.querySelectorAll('[data-act="delc"]').forEach(b => b.addEventListener('click', async () => {
              if (!window.confirm('确定删除这条评论吗?')) return;
              try {
                await ApiAdmin.adminDeleteComment(Number(b.dataset.cid));
                UI.toast('评论已删除', 'ok');
                loadRp();
              } catch (err) {
                UI.toast(err.detail || '删除失败', 'warn');
              }
            }));
          } catch (err) {
            rpList.innerHTML = `<div class="rail-empty">${UI.esc(err.detail || '举报加载失败')}</div>`;
          }
        };
        panel.querySelectorAll('.admin-tab').forEach(t => t.addEventListener('click', () => {
          panel.querySelectorAll('.admin-tab').forEach(x => x.classList.toggle('active', x === t));
          rpStatus = t.dataset.status;
          loadRp();
        }));
        panel.querySelector('.admin-tab[data-status="pending"]').classList.add('active');
        loadRp();
      };

      /* ---------- 面板:用户管理(超管) ---------- */
      const renderUsersTab = () => {
        panel.innerHTML = `
          <div class="admin-card">
            <h3 class="admin-card-title">👥 用户管理
              <span class="admin-tab" data-status="">全部</span>
              <span class="admin-tab" data-status="active">正常</span>
              <span class="admin-tab" data-status="disabled">已禁用</span>
            </h3>
            <div id="usrList"></div>
          </div>`;
        let usrStatus = '';
        const usrList = document.getElementById('usrList');
        const loadUsr = async () => {
          usrList.innerHTML = '<div class="sk-line w80"></div><div class="sk-line w60"></div>'.repeat(3);
          try {
            const res = await ApiAdmin.usersList({ status: usrStatus || undefined, page: 1, page_size: 50 });
            const items = (res.data && res.data.items) || [];
            const total = (res.data && res.data.total) || 0;
            usrList.innerHTML = items.length ? items.map(u => `
              <div class="fb-item">
                <div class="fb-head">
                  <span class="fb-movie">${UI.esc(u.username)} <i style="color:var(--text3)">#${u.userid}</i></span>
                  <span class="fb-status ${u.status === 'active' ? 'resolved' : ''}">${u.status === 'active' ? '正常' : '已禁用'}</span>
                </div>
                <div class="fb-note">${UI.esc(u.phone || '')} · ${UI.esc(u.email || '')}</div>
                <div class="fb-meta">注册于 ${UI.esc(UI.fmtTime(u.created_at))}</div>
                <div class="g-actions" style="margin-top:8px">
                  ${u.status === 'active'
                    ? `<button type="button" class="btn-ghost sm danger-btn" data-act="disable" data-id="${u.userid}">禁用</button>`
                    : `<button type="button" class="btn-ghost sm" data-act="enable" data-id="${u.userid}">恢复启用</button>`}
                  <button type="button" class="btn-ghost sm danger-btn" data-act="del" data-id="${u.userid}">软删除</button>
                </div>
              </div>`).join('')
              : '<div class="rail-empty">暂无用户</div>';
            const bind = (act, fn) => usrList.querySelectorAll(`[data-act="${act}"]`).forEach(b => b.addEventListener('click', () => fn(Number(b.dataset.id))));
            bind('disable', async id => {
              try { await ApiAdmin.userUpdateStatus(id, 'disabled'); UI.toast('用户已禁用(可恢复)', 'ok'); loadUsr(); } catch (err) { UI.toast(err.detail || '操作失败', 'warn'); }
            });
            bind('enable', async id => {
              try { await ApiAdmin.userUpdateStatus(id, 'active'); UI.toast('用户已恢复启用', 'ok'); loadUsr(); } catch (err) { UI.toast(err.detail || '操作失败', 'warn'); }
            });
            bind('del', async id => {
              if (!window.confirm('确定软删除该用户吗?删除后其昵称/手机/邮箱可重新注册')) return;
              try { await ApiAdmin.userDelete(id); UI.toast('用户已软删除', 'ok'); loadUsr(); } catch (err) { UI.toast(err.detail || '操作失败', 'warn'); }
            });
            usrList.insertAdjacentHTML('beforeend', `<div class="fb-meta" style="margin-top:12px">共 ${total} 名用户(显示前 50 条)</div>`);
          } catch (err) {
            usrList.innerHTML = `<div class="rail-empty">${UI.esc(err.detail || '用户列表加载失败')}</div>`;
          }
        };
        panel.querySelectorAll('.admin-tab').forEach(t => t.addEventListener('click', () => {
          panel.querySelectorAll('.admin-tab').forEach(x => x.classList.toggle('active', x === t));
          usrStatus = t.dataset.status;
          loadUsr();
        }));
        panel.querySelector('.admin-tab[data-status=""]').classList.add('active');
        loadUsr();
      };

      /* ---------- 面板:管理员账号(超管) ---------- */
      const renderAccountsTab = () => {
        panel.innerHTML = `
          <div class="admin-grid">
            <div class="admin-card">
              <h3 class="admin-card-title">🛡 管理员账号列表</h3>
              <div id="accList"></div>
            </div>
            <div class="admin-card">
              <h3 class="admin-card-title">➕ 新建管理员</h3>
              <form id="accCreateForm" class="g-form">
                <label class="g-field"><span>账号</span><input type="text" id="accName" maxlength="50"></label>
                <label class="g-field"><span>密码(8位以上,含字母和数字)</span><input type="password" id="accPwd"></label>
                <label class="g-field"><span>角色</span>
                  <select id="accRole"><option value="admin">普通管理员</option><option value="superadmin">超级管理员</option></select>
                </label>
                <div class="g-actions"><button type="submit" class="btn-primary">创建账号</button></div>
              </form>
            </div>
          </div>`;
        const accList = document.getElementById('accList');
        const loadAcc = async () => {
          accList.innerHTML = '<div class="sk-line w80"></div><div class="sk-line w60"></div>'.repeat(2);
          try {
            const res = await ApiAdmin.accountsList({ page: 1, page_size: 50 });
            const items = (res.data && res.data.items) || [];
            accList.innerHTML = items.length ? items.map(a => `
              <div class="fb-item">
                <div class="fb-head">
                  <span class="fb-movie">${UI.esc(a.username)} <i style="color:var(--text3)">#${a.adminid}</i></span>
                  <span class="fb-status ${a.role === 'superadmin' ? '' : 'resolved'}">${a.role === 'superadmin' ? '超级管理员' : '管理员'}${a.status === 'disabled' ? ' · 已禁用' : ''}</span>
                </div>
                <div class="fb-meta">创建于 ${UI.esc(UI.fmtTime(a.created_at))}</div>
                <div class="g-actions" style="margin-top:8px">
                  ${a.status === 'active'
                    ? `<button type="button" class="btn-ghost sm danger-btn" data-act="disable" data-id="${a.adminid}">禁用</button>`
                    : `<button type="button" class="btn-ghost sm" data-act="enable" data-id="${a.adminid}">启用</button>`}
                  <button type="button" class="btn-ghost sm danger-btn" data-act="del" data-id="${a.adminid}">删除</button>
                </div>
              </div>`).join('')
              : '<div class="rail-empty">暂无管理员账号</div>';
            const bind = (act, fn) => accList.querySelectorAll(`[data-act="${act}"]`).forEach(b => b.addEventListener('click', () => fn(Number(b.dataset.id))));
            bind('disable', async id => {
              try { await ApiAdmin.accountUpdate(id, { status: 'disabled' }); UI.toast('账号已禁用', 'ok'); loadAcc(); } catch (err) { UI.toast(err.detail || '操作失败', 'warn'); }
            });
            bind('enable', async id => {
              try { await ApiAdmin.accountUpdate(id, { status: 'active' }); UI.toast('账号已启用', 'ok'); loadAcc(); } catch (err) { UI.toast(err.detail || '操作失败', 'warn'); }
            });
            bind('del', async id => {
              if (!window.confirm('确定软删除该管理员账号吗?')) return;
              try { await ApiAdmin.accountDelete(id); UI.toast('账号已删除', 'ok'); loadAcc(); } catch (err) { UI.toast(err.detail || '操作失败', 'warn'); }
            });
          } catch (err) {
            accList.innerHTML = `<div class="rail-empty">${UI.esc(err.detail || '账号列表加载失败')}</div>`;
          }
        };
        document.getElementById('accCreateForm').addEventListener('submit', async e => {
          e.preventDefault();
          const username = document.getElementById('accName').value.trim();
          const password = document.getElementById('accPwd').value;
          const role = document.getElementById('accRole').value;
          if (!username || !password) { UI.toast('请填写账号和密码', 'warn'); return; }
          try {
            await ApiAdmin.accountCreate({ username, password, role });
            UI.toast('管理员账号创建成功', 'ok');
            document.getElementById('accCreateForm').reset();
            loadAcc();
          } catch (err) {
            UI.toast(err.detail || '创建失败', 'warn');
          }
        });
        loadAcc();
      };

      /* ---------- 面板:操作日志(超管) ---------- */
      const renderLogsTab = () => {
        panel.innerHTML = `
          <div class="admin-card">
            <h3 class="admin-card-title">📜 管理员操作日志</h3>
            <div id="logList"></div>
          </div>`;
        const logList = document.getElementById('logList');
        const loadLogs = async () => {
          logList.innerHTML = '<div class="sk-line w80"></div><div class="sk-line w60"></div>'.repeat(3);
          try {
            const res = await ApiAdmin.auditLogs({ page: 1, page_size: 50 });
            const items = (res.data && res.data.items) || [];
            const total = (res.data && res.data.total) || 0;
            logList.innerHTML = items.length ? items.map(l => `
              <div class="fb-item">
                <div class="fb-head">
                  <span class="fb-movie">${UI.esc(l.action)}</span>
                  <span class="fb-status resolved">${UI.esc(l.target_type)} #${UI.esc(String(l.target_id))}</span>
                </div>
                <div class="fb-meta">管理员 #${l.admin_id} · ${UI.esc(UI.fmtTime(l.created_at))}</div>
              </div>`).join('')
              : '<div class="rail-empty">暂无操作日志</div>';
            logList.insertAdjacentHTML('beforeend', `<div class="fb-meta" style="margin-top:12px">共 ${total} 条日志(显示前 50 条)</div>`);
          } catch (err) {
            logList.innerHTML = `<div class="rail-empty">${UI.esc(err.detail || '日志加载失败')}</div>`;
          }
        };
        loadLogs();
      };

      /* ---------- 标签切换 ---------- */
      const renderers = {
        movie: renderMovieTab,
        feedback: renderFeedbackTab,
        reports: renderReportsTab,
        users: renderUsersTab,
        accounts: renderAccountsTab,
        logs: renderLogsTab
      };
      const tabBtns = body.querySelectorAll('.admin-tab-btn');
      const switchTab = (key) => {
        tabBtns.forEach(b => b.classList.toggle('active', b.dataset.tab === key));
        (renderers[key] || renderMovieTab)();
      };
      tabBtns.forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
      switchTab(tabs[0].key);
    },

    /* ================= 登录 / 注册弹窗 ================= */
    openAuth(tab) {
      const modal = document.getElementById('authModal');
      modal.hidden = false;
      this.buildAuthWall();
      this.switchAuthTab(tab || 'login');
      document.getElementById('authClose').onclick = () => { modal.hidden = true; };
      modal.addEventListener('click', e => {
        if (e.target === modal) modal.hidden = true;
      });
    },

    buildAuthWall() {
      const wall = document.getElementById('authPosterWall');
      if (wall.dataset.built === '1') return;
      wall.dataset.built = '1';
      const picks = [318, 4993, 109487, 148478, 5618, 2324, 446, 79132, 98809];
      wall.innerHTML = picks.map(id => {
        const m = window.MOCK_MOVIES.find(x => x.movieid === id);
        return m ? `<div class="auth-poster-tile">${UI.posterImg(m.picture, m.name_zh, '')}</div>` : '';
      }).join('');
    },

    switchAuthTab(tab) {
      const tabs = document.querySelectorAll('.auth-tab');
      const loginForm = document.getElementById('loginForm');
      const regForm = document.getElementById('registerForm');
      const indicator = document.getElementById('authTabIndicator');
      tabs.forEach(t => t.classList.toggle('active', t.dataset.authtab === tab));
      loginForm.hidden = tab !== 'login';
      regForm.hidden = tab !== 'register';
      // 指示线滑动
      const activeTab = [...tabs].find(t => t.dataset.authtab === tab);
      if (activeTab && indicator) {
        indicator.style.left = activeTab.offsetLeft + 'px';
        indicator.style.width = activeTab.offsetWidth + 'px';
      }
    },

    bindAuthEvents() {
      // Tab 切换
      document.querySelectorAll('.auth-tab').forEach(t => t.addEventListener('click', () => this.switchAuthTab(t.dataset.authtab)));
      document.getElementById('goRegister').addEventListener('click', () => this.switchAuthTab('register'));
      document.getElementById('goLogin').addEventListener('click', () => this.switchAuthTab('login'));
      document.getElementById('goForgot').addEventListener('click', () => this.openForgotPassword());

      // 密码显隐
      document.querySelectorAll('[data-eye]').forEach(b => b.addEventListener('click', () => {
        const input = document.getElementById(b.dataset.eye);
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        b.querySelector('.eye-open').hidden = show;
        b.querySelector('.eye-closed').hidden = !show;
      }));

      // 登录提交
      document.getElementById('loginForm').addEventListener('submit', async e => {
        e.preventDefault();
        const account = document.getElementById('loginAccount').value.trim();
        const pwd = document.getElementById('loginPwd').value;
        if (!account) { UI.toast('请输入账号（昵称/手机号/邮箱）', 'warn'); return; }
        if (!pwd) { UI.toast('请输入密码', 'warn'); return; }
        const btn = document.getElementById('loginBtn');
        btn.disabled = true; btn.textContent = '登录中…';
        try {
          const res = await Api.login(account, pwd);
          Net.setToken(res.access_token);
          /* 后端签发 refresh_token：access 900 秒过期后前端自动续期 */
          if (res.refresh_token) Net.setRefreshToken(res.refresh_token);
          Net.setCurrentUserId(res.userid);
          const meRes = await Api.me();
          Net.setCurrentUser(meRes.data);
          document.getElementById('loginPwd').value = '';
          document.getElementById('authModal').hidden = true;
          this.renderTopbar();
          UI.toast('欢迎回来，' + meRes.data.username + '！', 'ok');
          this.route();
        } catch (err) {
          UI.toast(err.detail || '登录失败', 'warn');
        }
        btn.disabled = false; btn.textContent = '立即登录';
      });

      // 注册提交
      document.getElementById('registerForm').addEventListener('submit', async e => {
        e.preventDefault();
        const payload = {
          username: document.getElementById('regUsername').value.trim(),
          phone: document.getElementById('regPhone').value.trim(),
          email: document.getElementById('regEmail').value.trim(),
          password: document.getElementById('regPwd').value,
          confirm_password: document.getElementById('regPwd2').value
        };
        if (!payload.username) { UI.toast('请输入昵称', 'warn'); return; }
        if (!payload.phone) { UI.toast('请输入手机号', 'warn'); return; }
        if (!payload.email) { UI.toast('请输入邮箱', 'warn'); return; }
        const btn = document.getElementById('registerBtn');
        btn.disabled = true; btn.textContent = '注册中…';
        try {
          const res = await Api.register(payload);
          this.showRegisterSuccess(payload.username);
        } catch (err) {
          UI.toast(err.detail || '注册失败', 'warn');
        }
        btn.disabled = false; btn.textContent = '立即注册';
      });
    },

    showRegisterSuccess(username) {
      const formArea = document.querySelector('.auth-form');
      const body = document.getElementById('registerForm');
      const regBtn = document.getElementById('registerBtn');
      // 保留表单，插入成功卡片
      const box = document.createElement('div');
      box.className = 'reg-success';
      box.innerHTML = `
        <div class="reg-success-emoji">🎉</div>
        <h3>热烈欢迎用户：${UI.esc(username)}<br>账号注册成功！</h3>
        <button type="button" class="auth-submit" id="regGoLogin">请点击这里登录</button>
        <div class="reg-success-count">3 秒后自动跳转登录…</div>`;
      body.parentNode.insertBefore(box, body.nextSibling);
      box.scrollIntoView({ behavior: 'smooth', block: 'center' });
      document.getElementById('regGoLogin').addEventListener('click', () => {
        box.remove();
        this.switchAuthTab('login');
        document.getElementById('loginAccount').value = username;
        document.getElementById('regUsername').value = '';
        document.getElementById('regPhone').value = '';
        document.getElementById('regEmail').value = '';
        document.getElementById('regPwd').value = '';
        document.getElementById('regPwd2').value = '';
      });
      let n = 3;
      const timer = setInterval(() => {
        n -= 1;
        const el = box.querySelector('.reg-success-count');
        if (el) el.textContent = n + ' 秒后自动跳转登录…';
        if (n <= 0) {
          clearInterval(timer);
          box.remove();
          this.switchAuthTab('login');
          document.getElementById('loginAccount').value = username;
        }
      }, 1000);
    },

    /* ================= 我的资料 ================= */
    openProfile() {
      const user = Net.currentUser();
      if (!user) return;
      this.openGeneric(`
        <h3 class="g-title">👤 我的资料</h3>
        <form id="profileForm" class="g-form">
          <div class="pf-avatar-row">
            <div class="pf-avatar-preview" id="pfAvatarPreview">${user.avatar ? `<img src="${UI.esc(user.avatar)}" onerror="UI.posterOnError(this,'头像')">` : '<span>暂无头像</span>'}</div>
            <div class="pf-avatar-ctl">
              <label class="btn-ghost sm pf-file-btn">
                选择图片上传
                <input type="file" id="pfAvatarFile" accept="image/*" hidden>
              </label>
              <div class="pf-avatar-tip">支持 jpg/png/gif/webp 等,最大 5MB;上传后自动保存为头像</div>
            </div>
          </div>
          <label class="g-field"><span>昵称</span><input type="text" id="pfUsername" value="${UI.esc(user.username)}"></label>
          <label class="g-field"><span>邮箱</span><input type="email" id="pfEmail" value="${UI.esc(user.email || '')}"></label>
          <label class="g-field"><span>手机号</span><input type="tel" id="pfPhone" value="${UI.esc(user.phone || '')}"></label>
          <div class="g-actions">
            <button type="button" class="btn-ghost" id="pfCancel">取消</button>
            <button type="submit" class="btn-primary">保存修改</button>
          </div>
        </form>`);
      let avatarFile = null;
      const fileInput = document.getElementById('pfAvatarFile');
      fileInput.addEventListener('change', async () => {
        const file = fileInput.files && fileInput.files[0];
        if (!file) return;
        const btn = document.querySelector('.pf-file-btn');
        try {
          const res = await Api.uploadAvatar(file);
          const url = (res && res.data && res.data.avatar) || null;
          if (url) {
            avatarFile = null; // 已通过上传接口保存
            const u = Object.assign({}, Net.currentUser(), { avatar: url });
            Net.setCurrentUser(u);
            this.renderTopbar();
            const preview = document.getElementById('pfAvatarPreview');
            preview.innerHTML = `<img src="${UI.esc(url)}" onerror="UI.posterOnError(this,'头像')">`;
            UI.toast('头像上传成功', 'ok');
          }
        } catch (err) {
          UI.toast(err.detail || '头像上传失败', 'warn');
        }
      });
      document.getElementById('pfCancel').addEventListener('click', () => this.closeGeneric());
      document.getElementById('profileForm').addEventListener('submit', async e => {
        e.preventDefault();
        const payload = {
          username: document.getElementById('pfUsername').value.trim(),
          email: document.getElementById('pfEmail').value.trim(),
          phone: document.getElementById('pfPhone').value.trim()
        };
        try {
          await Api.updateMe(payload);
          Net.setCurrentUser(Object.assign({}, Net.currentUser(), payload));
          this.renderTopbar();
          this.closeGeneric();
          UI.toast('资料修改成功', 'ok');
        } catch (err) {
          UI.toast(err.detail || '保存失败', 'warn');
        }
      });
    },

    /* ================= 修改密码 ================= */
    openPassword() {
      this.openGeneric(`
        <h3 class="g-title">🔒 修改密码</h3>
        <form id="pwdForm" class="g-form">
          <label class="g-field"><span>原密码</span><input type="password" id="pwOld" autocomplete="current-password"></label>
          <label class="g-field"><span>新密码</span><input type="password" id="pwNew" autocomplete="new-password" placeholder="8 位以上，含字母和数字"></label>
          <label class="g-field"><span>确认新密码</span><input type="password" id="pwNew2" autocomplete="new-password"></label>
          <div class="g-actions">
            <button type="button" class="btn-ghost" id="pwCancel">取消</button>
            <button type="submit" class="btn-primary">确认修改</button>
          </div>
        </form>`);
      document.getElementById('pwCancel').addEventListener('click', () => this.closeGeneric());
      document.getElementById('pwdForm').addEventListener('submit', async e => {
        e.preventDefault();
        const oldP = document.getElementById('pwOld').value;
        const newP = document.getElementById('pwNew').value;
        const newP2 = document.getElementById('pwNew2').value;
        if (newP !== newP2) { UI.toast('两次输入的新密码不一致', 'warn'); return; }
        try {
          await Api.changePassword(oldP, newP);
          this.closeGeneric();
          /* 后端修改密码会使已签发令牌全部失效，需重新登录 */
          Net.clearSession();
          this.renderTopbar();
          this.openAuth('login');
          UI.toast('密码修改成功，请使用新密码重新登录', 'ok');
          const v = this.state.view;
          if (v && v.needsAuth) location.hash = '#/';
        } catch (err) {
          UI.toast(err.detail || '修改失败', 'warn');
        }
      });
    },

    /* ================= 忘记密码 ================= */
    openForgotPassword() {
      this.openGeneric(`
        <h3 class="g-title">🔑 找回密码</h3>
        <form id="forgotForm" class="g-form">
          <label class="g-field"><span>注册邮箱</span><input type="email" id="fgEmail" placeholder="用于接收验证码"></label>
          <div class="g-actions">
            <button type="button" class="btn-ghost" id="fgCancel">取消</button>
            <button type="button" class="btn-primary" id="fgSendBtn">发送验证码</button>
          </div>
          <label class="g-field" id="fgCodeField" hidden><span>邮箱验证码（6 位数字）</span><input type="text" id="fgCode" maxlength="6" placeholder="123456"></label>
          <label class="g-field" id="fgPwdField" hidden><span>新密码</span><input type="password" id="fgNewPwd" placeholder="8 位以上，含字母和数字"></label>
          <div class="g-actions" id="fgConfirmRow" hidden>
            <button type="button" class="btn-ghost" id="fgCancel2">取消</button>
            <button type="submit" class="btn-primary">确认重置密码</button>
          </div>
        </form>`);
      document.getElementById('fgCancel').addEventListener('click', () => this.closeGeneric());
      document.getElementById('fgCancel2').addEventListener('click', () => this.closeGeneric());
      const form = document.getElementById('forgotForm');
      document.getElementById('fgSendBtn').addEventListener('click', async () => {
        const email = document.getElementById('fgEmail').value.trim();
        if (!email) { UI.toast('请输入注册邮箱', 'warn'); return; }
        try {
          const r = await Api.forgotPasswordRequest(email);
          UI.toast(r.msg || '验证码已发送，请查收邮箱', 'ok');
          document.getElementById('fgCodeField').hidden = false;
          document.getElementById('fgPwdField').hidden = false;
          document.getElementById('fgConfirmRow').hidden = false;
        } catch (err) {
          UI.toast(err.detail || '发送失败', 'warn');
        }
      });
      form.addEventListener('submit', async e => {
        e.preventDefault();
        const email = document.getElementById('fgEmail').value.trim();
        const code = document.getElementById('fgCode').value.trim();
        const newPwd = document.getElementById('fgNewPwd').value;
        if (!code) { UI.toast('请输入验证码', 'warn'); return; }
        if (!newPwd) { UI.toast('请输入新密码', 'warn'); return; }
        try {
          await Api.forgotPasswordConfirm(email, code, newPwd);
          this.closeGeneric();
          this.switchAuthTab('login');
          document.getElementById('loginAccount').value = email;
          UI.toast('密码重置成功，请使用新密码登录', 'ok');
        } catch (err) {
          UI.toast(err.detail || '重置失败', 'warn');
        }
      });
    },

    openGeneric(html) {
      const modal = document.getElementById('genericModal');
      document.getElementById('genericCard').innerHTML = html;
      modal.hidden = false;
      modal.onclick = e => { if (e.target === modal) this.closeGeneric(); };
    },
    closeGeneric() {
      document.getElementById('genericModal').hidden = true;
    },

    /* ================= 快速评分悬浮组件 ================= */
    openQuickRate(movieid, anchorBtn) {
      const old = document.querySelector('.quickrate-pop');
      if (old) old.remove();
      const pop = document.createElement('div');
      pop.className = 'quickrate-pop';
      const m = window.MOCK_MOVIES.find(x => x.movieid === Number(movieid)) || null;
      const zh = m ? (m.name_zh || m.moviename) : '电影 #' + movieid;
      pop.innerHTML = `
        <div class="qr-head">快速评分 · ${UI.esc(zh)}</div>
        <div class="qr-chips">
          ${[1, 2, 3, 4, 5].map(v => `<button type="button" class="qr-chip" data-v="${v}" title="${v} 分 · ${this.scoreWord(v)}">${v}★<i>${this.scoreWord(v)}</i></button>`).join('')}
        </div>
        <div class="qr-stars"></div>
        <div class="qr-word"></div>
        <div class="qr-actions">
          <button type="button" class="btn-ghost sm" data-act="cancel">取消</button>
          <button type="button" class="btn-primary sm" data-act="submit">提交评分</button>
        </div>`;
      document.body.appendChild(pop);
      let sel = null;
      const widget = this.buildStarsInput(null, v => {
        sel = v;
        pop.querySelector('.qr-word').textContent = v ? v + '分 · ' + this.scoreWord(v) : '';
        pop.querySelectorAll('.qr-chip').forEach(c => c.classList.toggle('active', Number(c.dataset.v) === v));
      }, true);
      pop.querySelector('.qr-stars').appendChild(widget);
      pop.querySelectorAll('.qr-chip').forEach(c => c.addEventListener('click', () => {
        const v = Number(c.dataset.v);
        sel = sel === v ? null : v;
        widget.setValue(sel);
        pop.querySelector('.qr-word').textContent = sel ? sel + '分 · ' + this.scoreWord(sel) : '';
        pop.querySelectorAll('.qr-chip').forEach(x => x.classList.toggle('active', Number(x.dataset.v) === sel));
      }));
      const rect = anchorBtn.getBoundingClientRect();
      pop.style.left = Math.min(rect.left, window.innerWidth - 300) + 'px';
      pop.style.top = (rect.bottom + 8) + 'px';
      const close = () => pop.remove();
      pop.addEventListener('click', async e => {
        const act = e.target.closest('[data-act]');
        if (!act) return;
        if (act.dataset.act === 'cancel') { close(); return; }
        if (!this.requireAuth()) { close(); return; }
        if (sel === null) { UI.toast('请先选择评分', 'warn'); return; }
        try {
          const ratingResult = await Api.submitRatings([Number(movieid)], [sel]);
          UI.toast(Net.mode !== 'real' ? '评分已记入 personalratings' : ratingResult.recommendation_refresh_queued ? '评分已记入 personalratings，推荐正在后台刷新' : '评分已保存，推荐刷新任务未提交', 'ok');
        } catch (err) {
          UI.toast(err.detail || '评分失败', 'warn');
        }
        close();
      });
      document.addEventListener('click', function handler(e) {
        if (!pop.contains(e.target) && !anchorBtn.contains(e.target)) {
          document.removeEventListener('click', handler);
          pop.remove();
        }
      });
    },

    /* ================= 抽屉：已评清单 ================= */
    async openMyRatingsDrawer() {
      const layer = document.getElementById('drawerLayer');
      document.getElementById('drawerTitle').textContent = '🎞️ 我的已评清单';
      const body = document.getElementById('drawerBody');
      body.innerHTML = '<div class="sk-line w80"></div><div class="sk-line w60"></div>'.repeat(4);
      layer.hidden = false;
      try {
        const res = await Api.myRatings({ page: 1, page_size: 100 });
        const items = res.data.items || [];
        body.innerHTML = items.length ? items.map(r => {
          const zh = r.name_zh || r.moviename || '';
          return `
            <div class="drawer-rate-row" data-id="${r.movieid}">
              ${UI.posterImg(r.picture, zh, 'drawer-poster')}
              <div class="drawer-rate-info">
                <div class="drawer-rate-name">${UI.esc(zh)}</div>
                <div class="drawer-rate-time">${UI.esc(UI.fmtTime(r.rated_at))}</div>
              </div>
              <span class="drawer-rate-score">${UI.fmtRating(r.rating)} 分</span>
            </div>`;
        }).join('') : '<div class="rail-empty">还没有评分记录，快去打分吧</div>';
        body.querySelectorAll('.drawer-rate-row').forEach(row => row.addEventListener('click', () => {
          this.closeDrawer();
          location.hash = '#/movie/' + row.dataset.id;
        }));
      } catch (e) {
        body.innerHTML = `<div class="rail-empty">${UI.esc(e.detail || '加载失败')}</div>`;
      }
    },
    closeDrawer() {
      document.getElementById('drawerLayer').hidden = true;
    },

    /* ================= 海报放大 ================= */
    openLightbox(src) {
      const lb = document.getElementById('lightbox');
      const img = document.getElementById('lightboxImg');
      lb.hidden = false;
      img.src = UI.imageUrl(src || '');
      img.onerror = () => { img.src = UI.fallbackSvg('海报预览'); };
    },

    /* ================= 启动 ================= */
    init() {
      this.bindAuthEvents();
      document.getElementById('authClose').addEventListener('click', () => {
        document.getElementById('authModal').hidden = true;
      });
      document.getElementById('authModal').addEventListener('click', e => {
        if (e.target === e.currentTarget) e.currentTarget.hidden = true;
      });
      // 已评清单快捷入口（放在打分页）
      this.boot();
    }
  };

  window.App = App;
  document.addEventListener('DOMContentLoaded', () => App.init());
})();



