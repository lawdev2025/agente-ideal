// ==========================================================================
// PAINEL ADMIN - COLÉGIO IDEAL
// Todos os dados vêm exclusivamente do Supabase. Sem dados fictícios.
// ==========================================================================

let _sb = null;
let currentTab = 'dashboard';
let activeTable = 'school_products';
let activeContactId = null;
let chartConversations = null;
let chartSubjects = null;
let currentDonutView = 'intencoes';
let editRecordId = null;
let lastChartData = null;
let selectedUnitFilter = null; // null = todas as unidades
let cachedUnits = [];          // [{id, name}, ...] carregado do Supabase

// Gravação de áudio
let _mediaRecorder = null;
let _audioChunks = [];
let _recordingTimer = null;
let _recordingSeconds = 0;
let _audioBlob = null;

const _injected = window.__ADMIN_CONFIG__ || {};
let adminToken = _injected.ADMIN_TOKEN || '';
const BACKEND_URL = _injected.BACKEND_URL !== undefined
    ? _injected.BACKEND_URL
    : (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
        ? 'http://localhost:3000'
        : window.location.origin;

// ── Autenticação real ──────────────────────────────────────────────────────
let authToken = localStorage.getItem('AUTH_TOKEN') || '';
let currentUser = null;
// Compat: o restante do código usa `adminToken` no header. Sincronizamos aqui.
function authHeader() { return { 'Authorization': 'Bearer ' + (authToken || adminToken) }; }

async function doLogin(login, password) {
    const r = await fetch(BACKEND_URL + '/api/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login, password }),
    });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Falha no login');
    const data = await r.json();
    authToken = data.token; adminToken = data.token;
    localStorage.setItem('AUTH_TOKEN', authToken);
    currentUser = data.user;
    return data.user;
}

async function fetchMe() {
    if (!authToken) return null;
    const r = await fetch(BACKEND_URL + '/api/auth/me', { headers: authHeader() });
    if (!r.ok) return null;
    currentUser = (await r.json()).user;
    adminToken = authToken;
    return currentUser;
}

async function changePassword(currentPassword, newPassword) {
    const r = await fetch(BACKEND_URL + '/api/auth/change-password', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeader() },
        body: JSON.stringify({ currentPassword, newPassword }),
    });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Falha ao trocar senha');
}

function logout() { localStorage.removeItem('AUTH_TOKEN'); authToken = ''; currentUser = null; location.reload(); }

function showAuthGate(mode) {
    document.getElementById('auth-gate').style.display = 'flex';
    document.getElementById('login-form').style.display = mode === 'login' ? 'flex' : 'none';
    document.getElementById('change-form').style.display = mode === 'change' ? 'flex' : 'none';
}
function hideAuthGate() { document.getElementById('auth-gate').style.display = 'none'; }

// applyRoleUI: controla visibilidade do menu e trava o dashboard por unidade.
function applyRoleUI() {
  const isAdmin = currentUser && currentUser.role === 'admin';
  const setTab = (tab, show) => {
    const li = document.querySelector(`.sidebar-menu li[data-tab="${tab}"]`);
    if (li) li.style.display = show ? '' : 'none';
  };
  // Atendente de unidade só acessa Conversas (escopada à sua unidade). Todo o
  // resto — dashboard, banco, config, usuarios — é exclusivo do admin.
  setTab('dashboard', isAdmin);
  setTab('banco', isAdmin);
  setTab('config', isAdmin);
  setTab('templates', isAdmin);
  setTab('usuarios', isAdmin);

  // Atualiza nome e iniciais no rodapé da sidebar
  if (currentUser) {
    const nameEl = document.querySelector('.user-profile .user-info h4');
    const avatarEl = document.querySelector('.user-profile .avatar');
    if (nameEl) nameEl.textContent = currentUser.name || currentUser.login || 'Usuário';
    if (avatarEl) avatarEl.textContent = contactInitials(currentUser.name || currentUser.login);
  }

  if (!isAdmin && currentUser) {
    // Trava a visão da atendente na sua unidade (o backend também escopa).
    selectedUnitFilter = currentUser.unit;
    window.LOCKED_UNIT = currentUser.unit;
    // A aba padrão dela é Conversas — quem define isso é o afterAuth, depois
    // que o startPanel terminou de montar os handlers/carregadores.
  }
}

async function afterAuth() {
    applyRoleUI();
    await startPanel();
    // Atendente de unidade não tem dashboard: abre direto nas Conversas.
    if (currentUser && currentUser.role !== 'admin') activateTab('conversas');
}

let pendingChangeCurrentPassword = '';

async function bootAuth() {
    // Fix 2: garante que adminToken nunca carrega um valor legado antes da auth completar
    adminToken = '';

    let me;
    try {
        me = await fetchMe();
    } catch (_) {
        // Fix (resiliência): erro de rede → tela de login em vez de rejeição silenciosa
        showAuthGate('login');
        return false;
    }

    if (!me) { showAuthGate('login'); return false; }

    // Fix 1: se a senha precisa ser trocada, não temos a senha atual (ela só é
    // capturada no fluxo normal de login). Descartamos a sessão e pedimos que o
    // usuário entre novamente — o fluxo login → must_change → troca funciona corretamente.
    if (me.must_change_password) {
        localStorage.removeItem('AUTH_TOKEN');
        authToken = '';
        adminToken = '';
        currentUser = null;
        showAuthGate('login');
        const errEl = document.getElementById('login-error');
        if (errEl) errEl.textContent = 'Sua senha precisa ser atualizada. Entre novamente para definir uma nova.';
        return false;
    }

    await afterAuth();
    return true;
}
// ────────────────────────────────────────────────────────────────────────────

const TABLE_SCHEMAS = {
    school_products: [
        { name: 'id',           label: 'ID (Auto)',                type: 'text',     readonly: true, hiddenOnAdd: true },
        { name: 'unit_id',      label: 'Unidade',                  type: 'select',   required: true, dynamicOptions: 'school_units' },
        { name: 'category',     label: 'Categoria',                type: 'select',   required: true, options: [
            'Educação Infantil',
            'Ensino Fundamental — Anos Iniciais',
            'Ensino Fundamental — Anos Finais',
            'Ensino Médio',
            'Pré-Vestibular (Eixo)',
            'Escolinhas de Esporte',
            'Cursos Específicos'
        ]},
        { name: 'name',         label: 'Nome do Produto / Turma',  type: 'text',     required: true },
        { name: 'description',  label: 'Descrição',                type: 'textarea', required: false },
        { name: 'monthly_fee',  label: 'Mensalidade (R$)',         type: 'number',   required: false },
        { name: 'material_fee', label: 'Material Didático (R$)',   type: 'number',   required: false },
        { name: 'schedule',     label: 'Horário das Aulas',        type: 'text',     required: false },
        { name: 'image_url',    label: 'Foto / Imagem',            type: 'file',     required: false }
    ],
    school_levels: [
        { name: 'id', label: 'ID', type: 'text', required: true, readonlyOnEdit: true },
        { name: 'nivel', label: 'Nível Escolar', type: 'text', required: true },
        { name: 'descricao', label: 'Descrição (Séries)', type: 'text', required: true },
        { name: 'preco_mensal', label: 'Mensalidade (R$)', type: 'number', required: true },
        { name: 'preco_semestral', label: 'Semestral (R$)', type: 'number', required: true },
        { name: 'preco_anual', label: 'Anual (R$)', type: 'number', required: true },
        { name: 'incluso', label: 'Inclusos no Pacote (separados por vírgula)', type: 'textarea', required: true }
    ],
    school_contacts: [
        { name: 'id', label: 'ID (Auto)', type: 'text', readonly: true, hiddenOnAdd: true },
        { name: 'name', label: 'Nome do Setor/Pessoa', type: 'text', required: true },
        { name: 'role_title', label: 'Descrição de Suporte', type: 'text', required: true },
        { name: 'phone_number', label: 'Telefone (formato internacional, ex: 5591933235000)', type: 'text', required: true }
    ],
    school_materials: [
        { name: 'id', label: 'ID (Auto)', type: 'text', readonly: true, hiddenOnAdd: true },
        { name: 'nivel', label: 'Nível (Fundamental/Médio)', type: 'select', options: ['Ensino Fundamental', 'Ensino Médio'], required: true },
        { name: 'subject', label: 'Disciplina', type: 'text', required: true },
        { name: 'title', label: 'Título do Material', type: 'text', required: true },
        { name: 'download_url', label: 'Link de Download (URL)', type: 'text', required: true },
        { name: 'image_url', label: 'Imagem Ilustrativa (Foto/Upload)', type: 'file', required: false }
    ],
    school_units: [
        { name: 'id',             label: 'ID',                           type: 'text',     required: true, readonlyOnEdit: true },
        { name: 'name',           label: 'Nome da Unidade',              type: 'text',     required: true },
        { name: 'address',        label: 'Endereço',                     type: 'text',     required: true },
        { name: 'phone',          label: 'Telefone',                     type: 'text',     required: false },
        { name: 'whatsapp',       label: 'WhatsApp (deixe vazio)',       type: 'text',     required: false },
        { name: 'hours',          label: 'Horário de Funcionamento',     type: 'text',     required: false },
        { name: 'levels',         label: 'Níveis de Ensino Oferecidos',  type: 'text',     required: false },
        { name: 'infrastructure', label: 'Infraestrutura',               type: 'textarea', required: false },
        { name: 'activities',     label: 'Atividades Extracurriculares', type: 'text',     required: false },
        { name: 'capacity',       label: 'Capacidade Estimada',          type: 'text',     required: false },
        { name: 'visit_link',     label: 'Link de Agendamento de Visita', type: 'text',    required: false },
        { name: 'extra_info',     label: 'Observações (o bot usa como contexto)', type: 'textarea', required: false }
    ],
    school_faq: [
        { name: 'id',         label: 'ID (Auto)',  type: 'text',     readonly: true, hiddenOnAdd: true },
        { name: 'gatilhos',   label: 'Gatilhos (palavras/frases separadas por vírgula)', type: 'textarea', required: true },
        { name: 'resposta',   label: 'Resposta EXATA que o bot envia',                   type: 'textarea', required: true },
        { name: 'unit_id',    label: 'Unidade (opcional)',  type: 'select', required: false, dynamicOptions: 'school_units' },
        { name: 'ativo',      label: 'Ativo',       type: 'select', required: true, options: ['true', 'false'] },
        { name: 'prioridade', label: 'Prioridade (maior vence em empate)', type: 'number', required: false }
    ]
};

// 1. INICIALIZAÇÃO

// startPanel: inicializa o painel após autenticação bem-sucedida.
// Extraído do DOMContentLoaded original para suportar o fluxo de login real (bootAuth).
// Presença do usuário logado no painel (mesma lógica do /app: startPresence).
function startPresence() {
    const ping = () => { if (!document.hidden) fetch(BACKEND_URL + '/api/auth/me', { headers: authHeader() }).catch(() => {}); };
    setInterval(ping, 5 * 60 * 1000);
    document.addEventListener('visibilitychange', ping);
}

async function startPanel() {
    startPresence();
    initTabs();
    initTheme();

    // Conecta ao Supabase — carrega dados reais após conexão
    initConnection().then(connected => {
        if (connected) {
            loadDashboardStats();
        }
    });

    document.querySelectorAll('.btn-db-nav').forEach(btn => {
        btn.addEventListener('click', (e) => {
            document.querySelectorAll('.btn-db-nav').forEach(b => b.classList.remove('active'));
            e.currentTarget.classList.add('active');
            activeTable = e.currentTarget.getAttribute('data-table');
            loadDatabaseTable();
        });
    });

    document.querySelectorAll('.donut-pill').forEach(btn => {
        btn.addEventListener('click', () => loadDonutView(btn.dataset.view));
    });

    // Attach de mídia no composer
    const btnAttach = document.getElementById('btn-attach-media');
    const mediaInput = document.getElementById('media-file-input');
    if (btnAttach && mediaInput) {
        btnAttach.addEventListener('click', () => mediaInput.click());
        mediaInput.addEventListener('change', handleMediaAttachment);
    }

    // Gravação de áudio
    const btnMic = document.getElementById('btn-mic-record');
    if (btnMic) btnMic.addEventListener('click', toggleAudioRecording);

    document.getElementById('btn-add-row').addEventListener('click', openAddModal);
    document.getElementById('btn-close-modal').addEventListener('click', closeModal);
    document.getElementById('btn-cancel-modal').addEventListener('click', closeModal);
    document.getElementById('db-modal-form').addEventListener('submit', handleModalSubmit);
    document.getElementById('config-form').addEventListener('submit', saveConfigForm);
    document.getElementById('btn-clear-config').addEventListener('click', clearConfig);
    document.getElementById('contact-search').addEventListener('input', filterContacts);
    setupContactFilters();
    document.getElementById('btn-toggle-bot').addEventListener('click', toggleBotStatus);

    // Composer (atendente humano assume e responde) + navegação mobile
    const btnSend = document.getElementById('btn-send-message');
    if (btnSend) btnSend.addEventListener('click', sendHumanMessage);
    const btnBack = document.getElementById('btn-chat-back');
    if (btnBack) btnBack.addEventListener('click', closeChat);
    // Scroll infinito: ao chegar perto do topo, carrega o histórico anterior.
    const chatBox = document.getElementById('chat-messages-box');
    if (chatBox) chatBox.addEventListener('scroll', () => {
        if (chatBox.scrollTop < 80) loadOlderMessages();
    });
    const chatInput = document.getElementById('chat-input');
    if (chatInput) {
        chatInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendHumanMessage(); }
        });
        chatInput.addEventListener('input', () => autoGrow(chatInput));
    }

    // Ao voltar o foco pra aba/janela, puxa novidades na hora (não espera o poll).
    const refreshOnFocus = () => {
        if (currentTab !== 'conversas') return;
        refreshContactsList();
        if (activeContact) refreshActiveChat(activeContact);
    };
    window.addEventListener('focus', refreshOnFocus);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshOnFocus(); });

    // CSV import
    document.getElementById('btn-import-csv').addEventListener('click', openCSVModal);
    document.getElementById('btn-close-csv-modal').addEventListener('click', closeCSVModal);
    document.getElementById('btn-cancel-csv-modal').addEventListener('click', closeCSVModal);
    document.getElementById('btn-download-csv-example').addEventListener('click', downloadCSVExample);
    document.getElementById('btn-import-csv-confirm').addEventListener('click', importCSVData);

    const csvFileInput = document.getElementById('csv-file-input');
    csvFileInput.addEventListener('change', (e) => handleCSVFile(e.target.files[0]));

    const dropZone = document.getElementById('csv-drop-zone');
    dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('dragover'); });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
    dropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropZone.classList.remove('dragover');
        const file = e.dataTransfer.files[0];
        if (file) { document.getElementById('csv-file-input').files = e.dataTransfer.files; handleCSVFile(file); }
    });

    // Realtime via Supabase: subscriptions substituem o polling de 2s.
    // Fallback automatico pra polling de 30s se o canal nao subir em 10s.
    initRealtimeSubscriptions();

    // Drawer mobile: hambúrguer abre, overlay/click em item fecha.
    const navToggle = document.getElementById('nav-toggle-btn');
    const navOverlay = document.getElementById('sidebar-overlay');
    const adminContainer = document.querySelector('.admin-container');
    function closeNav() { if (adminContainer) adminContainer.classList.remove('nav-open'); }
    if (navToggle && adminContainer) {
        navToggle.addEventListener('click', function () { adminContainer.classList.toggle('nav-open'); });
    }
    if (navOverlay) navOverlay.addEventListener('click', closeNav);
    document.querySelectorAll('.sidebar-menu li').forEach(function (li) {
        li.addEventListener('click', closeNav);
    });

    // Abre a aba a partir do #hash (ex.: /admin#config vindo do drawer do app).
    function tabFromHash() {
        const h = (location.hash || '').replace('#', '');
        if (['dashboard', 'conversas', 'banco', 'config', 'usuarios'].indexOf(h) !== -1) {
            activateTab(h);
        }
    }
    window.addEventListener('hashchange', tabFromHash);
    tabFromHash();
} // fim de startPanel()

// Ponto de entrada: aguarda DOM e dispara fluxo de autenticação real.
document.addEventListener('DOMContentLoaded', () => {
    // Listeners dos formulários de auth (precisam estar prontos antes de bootAuth mostrar a tela)
    document.getElementById('login-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = document.getElementById('login-error'); errEl.textContent = '';
        const login = document.getElementById('login-input').value.trim();
        const password = document.getElementById('password-input').value;
        try {
            const user = await doLogin(login, password);
            if (user.must_change_password) { pendingChangeCurrentPassword = password; showAuthGate('change'); }
            else { hideAuthGate(); await afterAuth(); }
        } catch (err) { errEl.textContent = err.message; }
    });

    document.getElementById('change-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = document.getElementById('change-error'); errEl.textContent = '';
        const np = document.getElementById('new-password').value;
        const cp = document.getElementById('confirm-password').value;
        if (np.length < 6) { errEl.textContent = 'Mínimo 6 caracteres.'; return; }
        if (np !== cp) { errEl.textContent = 'As senhas não conferem.'; return; }
        try {
            await changePassword(pendingChangeCurrentPassword, np);
            currentUser.must_change_password = false;
            hideAuthGate(); await afterAuth();
        } catch (err) { errEl.textContent = err.message; }
    });

    bootAuth().catch(() => showAuthGate('login'));
});

// 2. ABAS
function initTabs() {
    document.querySelectorAll('.sidebar-menu li').forEach(item => {
        item.addEventListener('click', (e) => {
            activateTab(e.currentTarget.getAttribute('data-tab'));
        });
    });
}

// Troca de aba reutilizável (clique na sidebar ou navegação programática, ex.:
// drill-down de assunto). Devolve a promise do loader pra quem precisar aguardar.
function activateTab(tab) {
    // Guarda de papel: atendentes de unidade só acessam Conversas e o Mapa.
    // Qualquer outra aba (dashboard, banco, etc.) cai em conversas.
    if (currentUser && currentUser.role !== 'admin' && tab !== 'conversas' && tab !== 'mapa') {
        tab = 'conversas';
    }

    document.querySelectorAll('.sidebar-menu li').forEach(i =>
        i.classList.toggle('active', i.getAttribute('data-tab') === tab));

    currentTab = tab;
    document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
    document.getElementById(`tab-${tab}`).classList.add('active');

    const titles = {
        dashboard: { title: 'Painel de Controle', subtitle: 'Resumo estatístico do Agente Ideal e atendimento escolar' },
        conversas: { title: 'Central de Conversas', subtitle: 'Visualize os atendimentos do bot e gerencie o status em tempo real' },
        mapa: { title: 'Mapa Demográfico', subtitle: 'Distribuição dos alunos por bairro em Belém e Ananindeua' },
        banco: { title: 'Banco de Dados', subtitle: 'Edite, adicione ou exclua informações da base de conhecimento da escola' },
        config: { title: 'Configurações de Conexão', subtitle: 'Gerencie as chaves de integração do Supabase' },
        templates: { title: 'Modelos de Mensagem', subtitle: 'Templates aprovados pela Meta e público disponível por tag' },
        usuarios: { title: 'Usuários', subtitle: 'Gerencie os usuários e permissões do painel admin' }
    };
    document.getElementById('tab-title').textContent = titles[tab].title;
    document.getElementById('tab-subtitle').textContent = titles[tab].subtitle;

    if (tab === 'mapa') {
        // Carrega o mapa estático só na 1ª abertura (isola CSS/tema do painel).
        const frame = document.getElementById('mapa-frame');
        if (frame && !frame.src) frame.src = '/mapa/index.html';
        return;
    }
    if (tab === 'dashboard') return loadDashboardStats();
    if (tab === 'conversas') return loadConversationsTab();
    if (tab === 'banco') { loadDatabaseTable(); loadIntentLearning(); return; }
    if (tab === 'templates') return loadTemplates();
    if (tab === 'usuarios') return loadUsers();
    if (tab === 'config') return loadConfigUsersCard();
}

// Cartão "Usuários do CRM" na aba Configurações: resumo (total, admins,
// atendentes por unidade) + lista só-leitura. A gestão (criar, resetar senha,
// excluir) continua na aba Usuários — o botão leva pra lá. Mesmo endpoint e
// mesma trava de admin (requireAdmin no backend).
async function loadConfigUsersCard() {
    const resumo = document.getElementById('cfg-users-summary');
    const tb = document.querySelector('#cfg-users-table tbody');
    if (!resumo || !tb) return;
    try {
        const r = await fetch(BACKEND_URL + '/api/admin/users', { headers: authHeader() });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const users = (await r.json()).users || [];
        const ativos = users.filter(u => u.active);
        const admins = ativos.filter(u => u.role === 'admin').length;
        const atendentes = ativos.length - admins;
        const inativos = users.length - ativos.length;
        resumo.textContent =
            `${ativos.length} usuário${ativos.length === 1 ? '' : 's'} ativo${ativos.length === 1 ? '' : 's'}: ` +
            `${admins} admin${admins === 1 ? '' : 's'} e ${atendentes} atendente${atendentes === 1 ? '' : 's'}` +
            (inativos ? ` · ${inativos} inativo${inativos === 1 ? '' : 's'}` : '');
        tb.innerHTML = users.map(u => `
            <tr${u.active ? '' : ' class="cfg-user-inativo"'}>
              <td>${escapeHtml(u.name)}</td>
              <td>${escapeHtml(u.login)}</td>
              <td>${u.role === 'admin' ? 'Admin' : 'Atendente'}</td>
              <td>${escapeHtml(u.unit || 'Todas')}</td>
              <td>${u.active ? 'ativo' : 'inativo'}${u.must_change_password && u.active ? ' · falta trocar a senha' : ''}</td>
              <td>${presencaHtml(u)}</td>
            </tr>`).join('');
    } catch (e) {
        resumo.textContent = 'Não consegui carregar os usuários. Recarregue a página.';
        tb.innerHTML = '';
    }
}
document.addEventListener('click', (e) => {
    if (e.target && e.target.id === 'cfg-users-manage') activateTab('usuarios');
});

// ── Modelos de mensagem (templates) ───────────────────────────────────────────
// Só admin chega aqui: a aba some pelo applyRoleUI, activateTab redireciona e o
// backend responde 403. Mandar template é a única mensagem PAGA do WhatsApp.

const TEMPLATE_STATUS = {
    APPROVED: { rotulo: 'Aprovado', cls: 'tpl-ok' },
    PENDING: { rotulo: 'Em análise', cls: 'tpl-espera' },
    IN_APPEAL: { rotulo: 'Em recurso', cls: 'tpl-espera' },
    REJECTED: { rotulo: 'Rejeitado', cls: 'tpl-erro' },
    PAUSED: { rotulo: 'Pausado', cls: 'tpl-erro' },
    DISABLED: { rotulo: 'Desativado', cls: 'tpl-erro' },
};

// Enquanto houver modelo EM ANÁLISE, a aba recarrega sozinha: a Meta costuma
// responder em minutos e ninguém deve ficar apertando F5 pra saber.
let tplPollTimer = null;

function agendarPollTemplates(temPendente) {
    if (tplPollTimer) { clearTimeout(tplPollTimer); tplPollTimer = null; }
    if (!temPendente) return;
    tplPollTimer = setTimeout(() => {
        if (currentTab === 'templates') loadTemplates({ fresh: true });
    }, 20000);
}

async function loadTemplates(opts) {
    const alvo = document.getElementById('templates-list');
    if (!alvo) return;
    const fresh = opts && opts.fresh;
    if (!fresh) alvo.innerHTML = '<p class="tpl-vazio">Carregando…</p>';
    montarFormNovoTemplate();
    loadTemplateAudience(); // roda em paralelo, não depende da Meta
    try {
        const url = BACKEND_URL + '/api/admin/analytics/templates' + (fresh ? '?fresh=1' : '');
        const r = await fetch(url, { headers: authHeader() });
        if (r.status === 403) { alvo.innerHTML = '<p class="tpl-vazio">Sem permissão: esta aba é só do admin.</p>'; return; }
        if (!r.ok) { alvo.innerHTML = '<p class="tpl-vazio">Não consegui falar com o servidor.</p>'; return; }
        const d = await r.json();
        if (d.configured === false) {
            alvo.innerHTML = '<p class="tpl-vazio">Falta configurar o acesso à Meta (WHATSAPP_MANAGEMENT_TOKEN e WHATSAPP_WABA_ID).</p>';
            return;
        }
        if (d.erro) { alvo.innerHTML = `<p class="tpl-vazio">${escapeHtml(d.erro)}</p>`; return; }
        const lista = d.templates || [];
        templatesCarregados = lista;
        montarFormCampanha();
        const pendentes = lista.filter(t => t.status === 'PENDING' || t.status === 'IN_APPEAL');
        agendarPollTemplates(pendentes.length > 0);
        if (!lista.length) { alvo.innerHTML = '<p class="tpl-vazio">Nenhum modelo criado ainda.</p>'; return; }
        const aviso = pendentes.length
            ? `<p class="tpl-analise">⏳ ${pendentes.length} modelo(s) em análise na Meta. Esta lista se atualiza sozinha a cada 20s.</p>`
            : '';
        alvo.innerHTML = aviso + lista.map(renderTemplateCard).join('');
    } catch (e) {
        alvo.innerHTML = '<p class="tpl-vazio">Não consegui carregar os modelos.</p>';
    }
}

function renderTemplateCard(t) {
    const st = TEMPLATE_STATUS[t.status] || { rotulo: t.status || '—', cls: 'tpl-espera' };
    const botoes = (t.botoes || []).map(b => `<span class="tpl-botao">${escapeHtml(b)}</span>`).join('');
    const motivo = t.motivoRejeicao
        ? `<p class="tpl-motivo">Motivo da rejeição: ${escapeHtml(t.motivoRejeicao)}</p>` : '';
    const vars = t.variaveis ? `<span class="tpl-meta">${t.variaveis} variável(is)</span>` : '';
    return `
      <div class="tpl-card">
        <div class="tpl-topo">
          <strong>${escapeHtml(t.nome)}</strong>
          <span class="tpl-status ${st.cls}">${st.rotulo}</span>
        </div>
        <div class="tpl-linha">
          <span class="tpl-meta">${escapeHtml(t.categoria || '—')}</span>
          <span class="tpl-meta">${escapeHtml(t.idioma || '—')}</span>
          ${vars}
        </div>
        ${t.imagemUrl ? `<img class="tpl-card-imagem" src="${escapeHtml(t.imagemUrl)}" alt="Imagem do modelo" loading="lazy" />` : ''}
        <p class="tpl-corpo">${escapeHtml(t.corpo || '(sem corpo)')}</p>
        ${botoes ? `<div class="tpl-linha">${botoes}</div>` : ''}
        ${motivo}
      </div>`;
}

// Públicos por tag. O segundo número é quem está FORA da janela de 24h — esses
// só recebem via template (pago). Quem está dentro recebe texto livre, de graça.
// A chave casa com PUBLICOS no backend (api/admin/analytics/[tipo].ts): a tela
// e o disparo precisam falar do MESMO público, senão a contagem mente.
const TEMPLATE_AUDIENCIAS = [
    ['seletiva-realizaram', 'Seletivas realizaram (fizeram a prova)', q => q.eq('seletiva_status', 'realizou')],
    ['seletiva-resultado-recebeu', 'Seletiva · resultado recebido', q => q.eq('seletiva_resultado', 'recebeu')],
    ['seletiva-resultado-nao-recebeu', 'Seletiva · resultado não recebido', q => q.eq('seletiva_resultado', 'nao_recebeu')],
    ['seletiva-agendadas', 'Seletivas agendadas', q => q.eq('seletiva_status', 'agendada')],
    ['seletiva-pendentes', 'Seletiva · pendentes', q => q.eq('seletiva_status', 'pendente')],
    ['seletiva-inscritos', 'Seletiva · inscritos que não fizeram a prova', q => q.eq('seletiva_status', 'inscrito')],
    ['seletiva-interessados', 'Seletiva · todos os interessados', q => q.not('seletiva_status', 'is', null).neq('seletiva_status', 'matriculado')],
    ['matriculados', 'Matriculados 2027', q => q.eq('seletiva_status', 'matriculado')],
    ['interessados-matricula', 'Interessados em Matrícula (Seletiva + Matrícula)', q => q
        .or('interesse_matricula.is.true,seletiva_status.not.is.null')
        .or('seletiva_status.is.null,seletiva_status.neq.matriculado')],
    ['interessados-eixo', 'Interessados em Eixo', q => q
        .or('interesse_eixo.is.true,tag.eq.eixo')
        .or('seletiva_status.is.null,seletiva_status.neq.matriculado')],
    ['tag-matricula', 'Tag Matrícula', q => q.eq('tag', 'matricula')],
    ['tag-rematricula', 'Tag Rematrícula', q => q.eq('tag', 'rematricula')],
    ['tag-eixo', 'Tag Eixo', q => q.eq('tag', 'eixo')],
    ['tag-esporte', 'Tag Esporte', q => q.eq('tag', 'esporte')],
    ['todos', 'Todos os contatos', q => q],
];

// Contagem do público escolhido, pra confirmação antes de gastar.
const campanhaContagens = {};
let templatesCarregados = [];

async function contarPublico(aplicar) {
    if (!_sb) return { total: 0, fora: 0 };
    const corte = Date.now() - 24 * 60 * 60 * 1000;
    const base = () => aplicar(_sb.from('contacts').select('*', { count: 'exact', head: true }));
    // Sem last_seen_at (veio da planilha, nunca falou) também está fora da janela.
    const [a, b] = await Promise.all([
        base(),
        base().or(`last_seen_at.lt.${corte},last_seen_at.is.null`),
    ]);
    return { total: a.count || 0, fora: b.count || 0 };
}

async function loadTemplateAudience() {
    const alvo = document.getElementById('templates-audience');
    if (!alvo) return;
    if (!_sb) { alvo.innerHTML = '<p class="tpl-vazio">Sem conexão com o banco.</p>'; return; }
    alvo.innerHTML = '<p class="tpl-vazio">Carregando…</p>';
    try {
        const linhas = await Promise.all(TEMPLATE_AUDIENCIAS.map(async ([chave, rotulo, aplicar]) => {
            const { total, fora } = await contarPublico(aplicar);
            campanhaContagens[chave] = { total, fora };
            return `
              <div class="pub-linha">
                <span class="pub-nome">${escapeHtml(rotulo)}</span>
                <span class="pub-total">${total}</span>
                <span class="pub-fora">${fora} precisam de modelo</span>
              </div>`;
        }));
        alvo.innerHTML = linhas.join('');
        montarFormCampanha();
    } catch (e) {
        alvo.innerHTML = '<p class="tpl-vazio">Não consegui contar os contatos.</p>';
    }
}

// ── Disparo de campanha ───────────────────────────────────────────────────────
// Quem envia é o SERVIDOR (worker em /api/admin/analytics/campanha-worker):
// esta tela só cria a campanha e acompanha. Dá pra disparar, fechar o
// computador e acompanhar pelo celular no quadro "Andamento das campanhas".

function montarFormCampanha() {
    const selPublico = document.getElementById('camp-publico');
    const selTemplate = document.getElementById('camp-template');
    if (!selPublico || !selTemplate) return;
    // Roda de novo quando a Meta e as contagens chegam: guarda o que a pessoa
    // já escolheu pra não voltar pro primeiro item no meio do caminho.
    const publicoAntes = selPublico.value;
    const templateAntes = selTemplate.value;

    selPublico.innerHTML = TEMPLATE_AUDIENCIAS.map(([chave, rotulo]) => {
        const c = campanhaContagens[chave] || { total: 0 };
        return `<option value="${chave}">${escapeHtml(rotulo)} (${c.total})</option>`;
    }).join('');
    if (publicoAntes) selPublico.value = publicoAntes;

    const aprovados = templatesCarregados.filter(t => t.status === 'APPROVED');
    selTemplate.innerHTML = aprovados.length
        ? aprovados.map(t => `<option value="${escapeHtml(t.nome)}">${escapeHtml(t.nome)} · ${escapeHtml(t.idioma)}</option>`).join('')
        : '<option value="">Nenhum modelo aprovado ainda</option>';
    if (templateAntes && aprovados.some(t => t.nome === templateAntes)) selTemplate.value = templateAntes;

    selTemplate.onchange = atualizarPreviaCampanha;
    selPublico.onchange = atualizarPreviaCampanha;
    const btnTeste = document.getElementById('camp-btn-teste');
    const btnDisparar = document.getElementById('camp-btn-disparar');
    if (btnTeste) btnTeste.onclick = enviarTesteCampanha;
    if (btnDisparar) btnDisparar.onclick = dispararCampanha;
    atualizarPreviaCampanha();
    loadCampanhas();
    iniciarAcompanhamentoCampanhas();
}

// ── Andamento das campanhas ───────────────────────────────────────────────────
let campanhasRecentes = [];

const CAMP_STATUS = {
    enviando: ['Enviando', 'on'],
    montando: ['Montando a fila', 'on'],
    pausada: ['Pausada', 'pausa'],
    ativa: ['Parada (disparo antigo)', 'pausa'],
    concluida: ['Concluída', 'ok'],
    cancelada: ['Cancelada', 'off'],
};

function campPost(corpo) {
    return fetch(BACKEND_URL + '/api/admin/analytics/campanha', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, authHeader()),
        body: JSON.stringify(corpo),
    }).then(x => x.json());
}

function fmtDataHora(ms) {
    const d = new Date(Number(ms));
    return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }) + ' '
        + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

async function loadCampanhas() {
    const lista = document.getElementById('camp-lista');
    if (!lista) return;
    let r;
    try {
        r = await fetch(BACKEND_URL + '/api/admin/analytics/campanha?lista=1', { headers: authHeader() }).then(x => x.json());
    } catch (e) {
        lista.innerHTML = '<p class="tpl-vazio">Sem conexão. Tentando de novo…</p>';
        return;
    }
    if (!r || !Array.isArray(r.campanhas)) {
        lista.innerHTML = '<p class="tpl-vazio">Não consegui ler as campanhas.</p>';
        return;
    }
    campanhasRecentes = r.campanhas;
    const cota = document.getElementById('camp-cota');
    if (cota) cota.textContent = `Enviadas nas últimas 24h: ${r.jaHoje} de ${r.limite24h} permitidas.`;

    lista.innerHTML = r.campanhas.length ? r.campanhas.map(c => {
        const [rotulo, classe] = CAMP_STATUS[c.status] || [c.status, 'off'];
        const feito = (c.enviados || 0) + (c.falhas || 0);
        const pct = c.total ? Math.min(100, Math.round((feito / c.total) * 100)) : 0;
        const botoes = [];
        if (c.status === 'enviando') botoes.push(`<button type="button" class="btn-secundario" data-camp-acao="pausar" data-camp-id="${c.id}">Pausar</button>`);
        if ((c.status === 'pausada' || c.status === 'ativa') && c.pendentes > 0) botoes.push(`<button type="button" class="btn-secundario" data-camp-acao="retomar" data-camp-id="${c.id}">Retomar</button>`);
        if (['enviando', 'pausada', 'ativa', 'montando'].includes(c.status) && c.pendentes > 0) botoes.push(`<button type="button" class="btn-perigo" data-camp-acao="cancelar" data-camp-id="${c.id}">Cancelar o resto</button>`);
        return `
          <div class="camp-item">
            <div class="camp-item-topo">
              <b>#${c.id} · ${escapeHtml(c.template)}</b>
              <span class="camp-badge camp-badge-${classe}">${escapeHtml(rotulo)}</span>
            </div>
            <div class="camp-item-sub">${fmtDataHora(c.criada_em)} · ${escapeHtml(c.publico || '')}</div>
            <div class="camp-barra"><span style="width:${pct}%"></span></div>
            <div class="camp-item-sub"><b>${c.enviados}</b> enviadas · ${c.falhas} falhas · ${c.pendentes} na fila · de ${c.total}</div>
            ${botoes.length ? `<div class="camp-item-acoes">${botoes.join('')}</div>` : ''}
          </div>`;
    }).join('') : '<p class="tpl-vazio">Nenhuma campanha ainda.</p>';

    lista.querySelectorAll('[data-camp-acao]').forEach(b => { b.onclick = () => acaoCampanha(b.dataset.campAcao, Number(b.dataset.campId)); });
    renderExcluirLista();
}

async function acaoCampanha(acao, campanhaId) {
    const c = campanhasRecentes.find(x => x.id === campanhaId) || {};
    if (acao === 'retomar' && !confirm(`Retomar a campanha #${campanhaId} (${c.template})?\n\nVai enviar ESTE modelo para os ${c.pendentes} que ainda estão na fila dela.`)) return;
    if (acao === 'cancelar' && !confirm(`Cancelar a campanha #${campanhaId}? Os ${c.pendentes} que ainda estão na fila não vão receber.`)) return;
    const r = await campPost({ acao, campanhaId }).catch(() => ({ error: 'Falha de rede.' }));
    if (r.error) alert(r.error);
    loadCampanhas();
}

// Atualiza o andamento a cada 10s enquanto a aba está visível na tela.
let campanhasTimer = null;
function iniciarAcompanhamentoCampanhas() {
    if (campanhasTimer) return;
    campanhasTimer = setInterval(() => {
        const lista = document.getElementById('camp-lista');
        if (document.visibilityState === 'visible' && lista && lista.offsetParent !== null) loadCampanhas();
    }, 10000);
}

// ── Excluir quem já recebeu ───────────────────────────────────────────────────
function excluirSelecionadas() {
    return Array.from(document.querySelectorAll('#camp-excluir-lista input:checked')).map(i => Number(i.value));
}

function renderExcluirLista() {
    const alvo = document.getElementById('camp-excluir-lista');
    if (!alvo) return;
    const marcadas = new Set(excluirSelecionadas());
    const comEnvio = campanhasRecentes.filter(c => c.enviados > 0);
    alvo.innerHTML = comEnvio.length ? comEnvio.map(c => `
        <label class="camp-excluir-item">
          <input type="checkbox" value="${c.id}" ${marcadas.has(c.id) ? 'checked' : ''} />
          #${c.id} · ${escapeHtml(c.template)} · ${fmtDataHora(c.criada_em)} · ${c.enviados} receberam
        </label>`).join('') : '<p class="tpl-vazio">Nenhuma campanha com envio ainda.</p>';
    alvo.querySelectorAll('input').forEach(i => { i.onchange = atualizarPreviaCampanha; });
}

// 2MB: é o teto confortável do corpo do request da Vercel depois do base64
// inflar ~33%. Barramos aqui pra pessoa saber antes de esperar o upload.
const TPL_IMAGEM_MAX = 2 * 1024 * 1024;

// O arquivo vai como base64 no mesmo JSON do resto do formulário: é uma foto
// pequena e uma requisição só, sem precisar de multipart na serverless.
function lerImagemComoBase64(file) {
    return new Promise((resolve, reject) => {
        const leitor = new FileReader();
        leitor.onload = () => resolve(String(leitor.result));
        leitor.onerror = () => reject(new Error('Não consegui ler o arquivo.'));
        leitor.readAsDataURL(file);
    });
}

// Formulário de criação: manda pra Meta e já mostra o modelo em análise.
function montarFormNovoTemplate() {
    const toggle = document.getElementById('tpl-novo-toggle');
    const form = document.getElementById('tpl-novo-form');
    if (!toggle || !form || form.dataset.pronto) return;
    form.dataset.pronto = '1';
    toggle.onclick = () => { form.hidden = !form.hidden; };

    const campoImagem = document.getElementById('tpl-imagem');
    const previaImagem = document.getElementById('tpl-imagem-previa');
    if (campoImagem) {
        campoImagem.onchange = () => {
            const file = campoImagem.files && campoImagem.files[0];
            previaImagem.hidden = true;
            if (!file) return;
            if (file.size > TPL_IMAGEM_MAX) {
                alert('Imagem grande demais (máx. 2MB). Escolha um arquivo menor.');
                campoImagem.value = '';
                return;
            }
            previaImagem.src = URL.createObjectURL(file);
            previaImagem.hidden = false;
        };
    }

    form.onsubmit = async (e) => {
        e.preventDefault();
        const msg = document.getElementById('tpl-novo-msg');
        const corpo = {
            nome: document.getElementById('tpl-nome').value.trim(),
            categoria: document.getElementById('tpl-categoria').value,
            corpo: document.getElementById('tpl-corpo').value.trim(),
            botaoTexto: document.getElementById('tpl-botao-texto').value.trim(),
            botaoUrl: document.getElementById('tpl-botao-url').value.trim(),
        };
        const file = campoImagem && campoImagem.files && campoImagem.files[0];
        if (file) {
            msg.textContent = 'Preparando a imagem…';
            try {
                corpo.imagemBase64 = await lerImagemComoBase64(file);
                corpo.imagemTipo = file.type;
            } catch (err) {
                msg.textContent = 'Não consegui ler a imagem. Escolha o arquivo de novo.';
                return;
            }
        }
        msg.textContent = 'Enviando…';
        try {
            const r = await fetch(BACKEND_URL + '/api/admin/analytics/templates', {
                method: 'POST',
                headers: Object.assign({ 'Content-Type': 'application/json' }, authHeader()),
                body: JSON.stringify(corpo),
            }).then(x => x.json());
            if (r.erro) { msg.textContent = r.erro; return; }
            msg.textContent = 'Enviado! Agora é aguardar a análise da Meta.';
            form.reset();
            if (previaImagem) previaImagem.hidden = true;
            form.hidden = true;
            loadTemplates({ fresh: true });
        } catch (err) {
            msg.textContent = 'Falha de rede ao criar o modelo.';
        }
    };
}

function templateSelecionado() {
    const nome = (document.getElementById('camp-template') || {}).value || '';
    return templatesCarregados.find(t => t.nome === nome) || null;
}

// Ordem de grandeza da tarifa no Brasil por categoria (o valor exato sai na
// fatura da Meta). Utilidade é ~8x mais barata que marketing, então mostrar
// preço de marketing para um modelo de utilidade assusta à toa.
const TARIFA = { MARKETING: 0.06, UTILITY: 0.008, AUTHENTICATION: 0.03 };

// Número EXATO de quem vai receber, calculado pelo servidor (já sem quem
// recebeu as campanhas marcadas). O disparo só sai com a prévia em dia.
let previaCampanha = null; // { chave, total, excluidos }
let previaSeq = 0;

function chavePrevia() {
    const publico = (document.getElementById('camp-publico') || {}).value || '';
    return publico + '|' + excluirSelecionadas().sort((a, b) => a - b).join(',');
}

async function atualizarPreviaCampanha() {
    const previa = document.getElementById('camp-previa');
    if (!previa) return;
    const t = templateSelecionado();
    if (!t) { previa.textContent = 'Crie e aprove um modelo na Meta para poder disparar.'; return; }
    const publico = (document.getElementById('camp-publico') || {}).value || '';
    if (!publico) return;
    const chave = chavePrevia();
    if (!previaCampanha || previaCampanha.chave !== chave) {
        previa.textContent = 'Calculando quantos vão receber…';
        const seq = ++previaSeq;
        const r = await campPost({ acao: 'previa', publico, excluirCampanhas: excluirSelecionadas() })
            .catch(() => ({ error: 'Falha de rede.' }));
        if (seq !== previaSeq) return; // a pessoa mudou a escolha no meio
        if (r.error) { previa.textContent = 'Não consegui calcular: ' + r.error; previaCampanha = null; return; }
        previaCampanha = { chave, total: r.total, excluidos: r.excluidos };
    }
    const tarifa = TARIFA[t.categoria] || 0.06;
    const custo = (previaCampanha.total * tarifa).toFixed(2);
    const gratis = t.categoria === 'UTILITY' ? ' Quem falou com o bot nas últimas 24h não é cobrado.' : '';
    const fora = previaCampanha.excluidos
        ? ` (${previaCampanha.excluidos} do público ficam de fora porque já receberam)`
        : '';
    previa.innerHTML = `Vai enviar <b>${previaCampanha.total}</b> mensagens usando <b>${escapeHtml(t.nome)}</b> `
        + `(${escapeHtml(t.categoria || '—')})${fora}. Custo estimado: <b>US$ ${custo}</b>.${gratis}`;
}

async function enviarTesteCampanha() {
    const t = templateSelecionado();
    const numero = (document.getElementById('camp-teste-numero') || {}).value.trim();
    const status = document.getElementById('camp-status');
    const caixa = document.getElementById('camp-progresso');
    if (!t) return alert('Escolha um modelo aprovado.');
    if (!numero) return alert('Informe o número do teste, com DDI e DDD.');
    caixa.hidden = false;
    status.textContent = 'Enviando teste…';
    const r = await fetch(BACKEND_URL + '/api/admin/analytics/campanha', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, authHeader()),
        body: JSON.stringify({ acao: 'teste', template: t.nome, idioma: t.idioma, numero }),
    }).then(x => x.json()).catch(() => ({ ok: false, erro: 'Falha de rede.' }));
    status.textContent = r.ok ? 'Teste enviado. Confira o WhatsApp desse número.' : ('Falhou: ' + (r.erro || 'erro'));
}

async function dispararCampanha() {
    const t = templateSelecionado();
    const selPublico = document.getElementById('camp-publico');
    const chave = selPublico.value;
    const rotulo = selPublico.options[selPublico.selectedIndex].textContent;
    const botao = document.getElementById('camp-btn-disparar');
    const caixa = document.getElementById('camp-progresso');
    const status = document.getElementById('camp-status');
    if (!t) return alert('Escolha um modelo aprovado.');
    if (botao.disabled) return; // clique duplo criaria duas campanhas

    botao.disabled = true;
    try {
        // Recalcula na hora: o público muda ao longo do dia.
        previaCampanha = null;
        await atualizarPreviaCampanha();
        if (!previaCampanha) return alert('Não consegui calcular o público. Tente de novo.');
        if (!previaCampanha.total) return alert('Ninguém para enviar: o público está vazio ou todos já receberam.');

        const excluir = excluirSelecionadas();
        const custo = (previaCampanha.total * (TARIFA[t.categoria] || 0.06)).toFixed(2);
        const fora = excluir.length
            ? `\nFicam de fora ${previaCampanha.excluidos} que já receberam a(s) campanha(s) #${excluir.join(', #')}.`
            : '';
        const emAndamento = campanhasRecentes.filter(c => c.status === 'enviando');
        const aviso = emAndamento.length
            ? `\n\nAtenção: a campanha #${emAndamento[0].id} ainda está enviando. Esta entra na fila e começa quando aquela terminar.`
            : '';
        if (!confirm(`Enviar "${t.nome}" para ${previaCampanha.total} contatos (${rotulo})?${fora}\n\nCusto estimado: US$ ${custo}. Isso é cobrado pela Meta.\n\nO envio roda no servidor: pode fechar esta tela depois.${aviso}`)) return;

        caixa.hidden = false;
        status.textContent = 'Montando a fila…';
        const criada = await campPost({
            acao: 'criar', template: t.nome, idioma: t.idioma, publico: chave, corpo: t.corpo, excluirCampanhas: excluir,
        });
        if (criada.error) { status.textContent = criada.error; return; }
        status.textContent = `Campanha #${criada.campanhaId} criada para ${criada.total} contatos. O servidor já está enviando: pode fechar esta tela e acompanhar em "Andamento das campanhas", inclusive pelo celular.`;
        loadCampanhas();
    } catch (e) {
        status.textContent = 'Erro de rede ao criar a campanha. Confira em "Andamento das campanhas" antes de tentar de novo, para não duplicar.';
    } finally {
        botao.disabled = false;
    }
}

// ── Usuários: CRUD ────────────────────────────────────────────────────────────

// "Online agora" se o app/painel dela bateu presença nos últimos 10 min (o
// batimento é de 5 em 5). Sem a coluna (SQL não rodado) → "sem registro".
const ONLINE_MS = 10 * 60 * 1000;
function presencaHtml(u) {
    if (!u.last_seen_at) return '<span class="uso-off">sem registro</span>';
    if (Date.now() - Number(u.last_seen_at) < ONLINE_MS) return '<span class="uso-on">● online agora</span>';
    return fmtQuando(u.last_seen_at);
}
function fmtQuando(ts) {
    const d = new Date(Number(ts));
    const hoje = new Date();
    const ontem = new Date(Date.now() - 86400000);
    const hm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === hoje.toDateString()) return 'hoje ' + hm;
    if (d.toDateString() === ontem.toDateString()) return 'ontem ' + hm;
    const dias = Math.floor((Date.now() - d.getTime()) / 86400000);
    const data = d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }) + ' ' + hm;
    // Parado há muito tempo precisa saltar aos olhos, não parecer "recente".
    return dias >= 7 ? `${data} <span class="uso-velho">· há ${dias} dias</span>` : data;
}

async function loadUsers() {
    const r = await fetch(BACKEND_URL + '/api/admin/users', { headers: authHeader() });
    const tb = document.querySelector('#users-table tbody');
    // Antes voltava calado e a tabela ficava vazia, parecendo "sem usuários".
    if (!r.ok) { tb.innerHTML = '<tr><td colspan="11">Não consegui carregar os usuários (erro ' + r.status + '). Recarregue a página.</td></tr>'; return; }
    const { users } = await r.json();
    tb.innerHTML = (users || []).map(u => {
        const uso = u.uso || {};
        const h = uso.hoje || {}, d7 = uso.dias7 || {}, d30 = uso.dias30 || {};
        return `
        <tr data-id="${u.id}">
          <td>${escapeHtml(u.name)}</td>
          <td>${escapeHtml(u.login)}</td>
          <td>${u.role === 'admin' ? 'Admin' : 'Atendente'}</td>
          <td>${escapeHtml(u.unit || 'Todas')}</td>
          <td>${u.active ? 'ativo' : 'inativo'}</td>
          <td>${presencaHtml(u)}</td>
          <td>${uso.ultima_msg_at ? fmtQuando(uso.ultima_msg_at) : '—'}</td>
          <td class="uso-num" title="conversas respondidas · mensagens enviadas">${h.atendimentos || 0} <small>· ${h.mensagens || 0}</small></td>
          <td class="uso-num" title="conversas respondidas · mensagens enviadas">${d7.atendimentos || 0} <small>· ${d7.mensagens || 0}</small></td>
          <td class="uso-num" title="conversas respondidas · mensagens enviadas">${d30.atendimentos || 0} <small>· ${d30.mensagens || 0}</small></td>
          <td>
            <button class="btn btn-sm js-reset">Resetar senha</button>
            <button class="btn btn-sm js-del">Excluir</button>
          </td>
        </tr>`;
    }).join('');
}

// Delegação de clique para CRUD de usuários e "Trocar minha senha"
// Registrado uma única vez (guarda via flag no document).
if (!document.__adminUsersListenerSet) {
    document.__adminUsersListenerSet = true;
    document.addEventListener('click', async (e) => {
        // ── Novo usuário ──────────────────────────────────────────────────────
        if (e.target.id === 'btn-new-user') {
            const name  = prompt('Nome:'); if (!name) return;
            const login = prompt('Login (e-mail):'); if (!login) return;
            const role  = prompt('Papel (admin/unit):', 'unit'); if (!role) return;
            const unit  = role === 'unit' ? prompt('Unidade (AM/BC/CN):', 'AM') : null;
            const password = prompt('Senha inicial:'); if (!password) return;
            const r = await fetch(BACKEND_URL + '/api/admin/users', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...authHeader() },
                body: JSON.stringify({ name, login, email: login, role, unit, password }),
            });
            if (!r.ok) { alert((await r.json().catch(() => ({}))).error || 'Erro ao criar usuário'); return; }
            loadUsers();
            return;
        }

        // ── Ações sobre linha da tabela ───────────────────────────────────────
        const tr = e.target.closest('#users-table tr[data-id]');

        if (tr && e.target.classList.contains('js-reset')) {
            const np = prompt('Nova senha (mín. 6):');
            if (!np || np.length < 6) return;
            const r = await fetch(BACKEND_URL + '/api/admin/users/' + tr.dataset.id, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', ...authHeader() },
                body: JSON.stringify({ resetPassword: np }),
            });
            if (!r.ok) { alert((await r.json().catch(() => ({}))).error || 'Erro ao resetar senha'); return; }
            alert('Senha resetada. O usuário troca no próximo login.');
            return;
        }

        if (tr && e.target.classList.contains('js-del')) {
            if (!confirm('Excluir (desativar) este usuário?')) return;
            const r = await fetch(BACKEND_URL + '/api/admin/users/' + tr.dataset.id, {
                method: 'DELETE',
                headers: authHeader(),
            });
            if (!r.ok) { alert((await r.json().catch(() => ({}))).error || 'Erro ao excluir usuário'); return; }
            loadUsers();
            return;
        }

        // ── Trocar minha senha (botão na aba Usuários e no footer da sidebar) ─
        // closest() para o clique funcionar mesmo no ícone/texto dentro do botão.
        if (e.target.closest('#btn-my-password, #btn-change-pw-footer')) {
            const cur = prompt('Senha atual:'); if (!cur) return;
            const np  = prompt('Nova senha (mín. 6):');
            if (!np || np.length < 6) { alert('A nova senha deve ter pelo menos 6 caracteres.'); return; }
            try { await changePassword(cur, np); alert('Senha alterada com sucesso.'); }
            catch (err) { alert(err.message); }
        }
    });
}

// 3. TEMA
function initTheme() {
    const toggleBtn = document.getElementById('theme-toggle-btn');
    if (!toggleBtn) return;
    toggleBtn.addEventListener('click', () => {
        const isDark = document.documentElement.classList.toggle('dark');
        localStorage.setItem('theme', isDark ? 'dark' : 'light');
        updateThemeIcon();
        // Re-renderiza gráficos com as cores corretas do novo tema
        if (lastChartData) {
            setTimeout(() => renderCharts(lastChartData.msgCounts, lastChartData.subjects, lastChartData.days), 30);
        }
    });
    const savedTheme = localStorage.getItem('theme') || 'dark';
    if (savedTheme === 'dark') document.documentElement.classList.add('dark');
    else document.documentElement.classList.remove('dark');
    updateThemeIcon();
}

function updateThemeIcon() {
    const toggleBtn = document.getElementById('theme-toggle-btn');
    if (!toggleBtn) return;
    const isDark = document.documentElement.classList.contains('dark');
    toggleBtn.querySelector('i').className = isDark ? 'fa-solid fa-sun' : 'fa-solid fa-moon';
    toggleBtn.querySelector('span').textContent = isDark ? 'Tema Claro' : 'Tema Escuro';
}

// 4. CONEXÃO SUPABASE
async function initConnection() {
    const statusText = document.getElementById('supabase-status-text');
    const statusIndicator = document.querySelector('.status-indicator');

    let url = _injected.SUPABASE_URL || null;
    let key = _injected.SUPABASE_ANON_KEY || null;
    if (_injected.ADMIN_TOKEN) adminToken = _injected.ADMIN_TOKEN;

    url = localStorage.getItem('SUPABASE_URL') || url;
    key = localStorage.getItem('SUPABASE_ANON_KEY') || key;

    // Tenta sempre obter as credenciais reais do .env do servidor local
    for (const fetchUrl of ['/api/config', `${BACKEND_URL}/api/config`]) {
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 2000);
            const res = await fetch(fetchUrl, { signal: controller.signal });
            clearTimeout(timeoutId);
            if (res.ok) {
                const cfg = await res.json();
                if (cfg.SUPABASE_URL && !url) url = cfg.SUPABASE_URL;
                if (cfg.SUPABASE_ANON_KEY && !key) key = cfg.SUPABASE_ANON_KEY;
                // NÃO troca o token do usuário logado por um vindo daqui: era
                // assim que uma atendente virava admin no painel.

                // Popula os campos do formulário na aba de configurações
                if (cfg.SUPABASE_URL) document.getElementById('input-supabase-url').value = cfg.SUPABASE_URL;
                if (cfg.SUPABASE_ANON_KEY) document.getElementById('input-supabase-key').value = cfg.SUPABASE_ANON_KEY;
                if (cfg.LLM_PROVIDER) document.getElementById('select-llm-provider').value = cfg.LLM_PROVIDER;
                if (cfg.ANTHROPIC_API_KEY) document.getElementById('input-anthropic-key').value = cfg.ANTHROPIC_API_KEY;
                if (cfg.GEMINI_API_KEY) document.getElementById('input-gemini-key').value = cfg.GEMINI_API_KEY;
                if (cfg.TELEGRAM_BOT_TOKEN) document.getElementById('input-telegram-token').value = cfg.TELEGRAM_BOT_TOKEN;
                if (cfg.TELEGRAM_CHAT_ID) document.getElementById('input-telegram-chat-id').value = cfg.TELEGRAM_CHAT_ID;
                if (cfg.WHATSAPP_PHONE_NUMBER_ID) document.getElementById('input-whatsapp-phone-id').value = cfg.WHATSAPP_PHONE_NUMBER_ID;
                if (cfg.WHATSAPP_ACCESS_TOKEN) document.getElementById('input-whatsapp-token').value = cfg.WHATSAPP_ACCESS_TOKEN;
                if (cfg.WHATSAPP_VERIFY_TOKEN) document.getElementById('input-whatsapp-verify-token').value = cfg.WHATSAPP_VERIFY_TOKEN;
                break;
            }
        } catch (e) { /* silent fail se o servidor local estiver offline */ }
    }

    if (url) document.getElementById('input-supabase-url').value = url;
    if (key) document.getElementById('input-supabase-key').value = key;

    if (!url || !key) {
        statusText.textContent = 'Supabase não configurado';
        statusIndicator.className = 'status-indicator offline';
        return false;
    }

    try {
        if (!window.supabase) throw new Error('SDK do Supabase não carregada.');
        _sb = window.supabase.createClient(url, key);

        const checkPromise = _sb.from('school_contacts').select('count', { count: 'exact', head: true });
        const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout ao conectar ao Supabase')), 4000));
        
        await Promise.race([checkPromise, timeoutPromise]);

        statusText.textContent = 'Conectado ao Supabase';
        statusIndicator.className = 'status-indicator online';
        iniciarFaixaWhatsApp();
        return true;
    } catch (err) {
        statusText.textContent = 'Erro de Conexão';
        statusIndicator.className = 'status-indicator offline';
        console.error('Erro de conexão Supabase:', err);
        _sb = null;
        return false;
    }
}

// ── Faixa "WhatsApp parado" ───────────────────────────────────────────────────
// O monitor do servidor (src/monitor/whatsapp-health.ts) grava em bot_state
// quando a Meta para de entregar por problema da CONTA (pagamento, bloqueio,
// token). Enquanto durar, o painel mostra uma faixa vermelha no topo.
let faixaWhatsAppTimer = null;
async function atualizarFaixaWhatsApp() {
    if (!_sb) return;
    let faixa = document.getElementById('faixa-whatsapp');
    try {
        const { data } = await _sb.from('bot_state').select('value').eq('key', 'monitor_whatsapp_parado').maybeSingle();
        if (!data || !data.value) { if (faixa) faixa.remove(); return; }
        const p = JSON.parse(data.value);
        if (!faixa) {
            faixa = document.createElement('div');
            faixa.id = 'faixa-whatsapp';
            faixa.className = 'faixa-whatsapp';
            document.body.prepend(faixa);
        }
        const como = p.codigo === 131042
            ? ' Resolva em Meta Business → Faturamento: pague o valor pendente da conta do WhatsApp.'
            : '';
        faixa.textContent = `🚨 O WhatsApp do colégio parou de entregar mensagens desde ${fmtDataHora(p.desde)}: ${p.motivo} (erro ${p.codigo}). `
            + `O bot recebe, mas ninguém recebe as respostas.${como}`;
    } catch (e) { /* tabela/permite: sem faixa */ }
}
function iniciarFaixaWhatsApp() {
    atualizarFaixaWhatsApp();
    if (!faixaWhatsAppTimer) faixaWhatsAppTimer = setInterval(atualizarFaixaWhatsApp, 60000);
}

// Classifica mensagens do Supabase em categorias de assunto para o donut.
async function fetchSubjectsFromSb() {
    const out = { 'Mensalidades / Valores': 0, 'Matrículas & Vagas': 0, 'Materiais / Livros': 0, 'Contatos / Secretaria': 0, 'Horários & Grade': 0, 'Reclamações': 0, 'Outras dúvidas': 0 };
    if (!_sb) return out;
    try {
        const { data: msgs } = await _sb.from('messages').select('content').eq('role', 'user');
        (msgs || []).forEach(msg => {
            const t = (msg.content || '').toLowerCase();
            if (t.match(/reclama|insatisf|péssim|pessim|horrível|horrivel|absurd|descaso|decep|não gostei|nao gostei|vergonha|pior atend/)) out['Reclamações']++;
            else if (t.match(/mensal|preço|valor|pagamento|custo/)) out['Mensalidades / Valores']++;
            else if (t.match(/matrícula|matricula|vaga|inscrição|inscrever/)) out['Matrículas & Vagas']++;
            else if (t.match(/material|livro|apostila|caderno/)) out['Materiais / Livros']++;
            else if (t.match(/contato|telefone|whatsapp|secretaria|falar com/)) out['Contatos / Secretaria']++;
            else if (t.match(/horário|horario|aula|grade|calendário/)) out['Horários & Grade']++;
            else out['Outras dúvidas']++;
        });
    } catch (e) { /* silencia — retorna zeros */ }
    return out;
}

async function loadDashboardStats() {
    // Try backend API first (SQLite — auto-updates with each new message)
    if (adminToken) {
        try {
            const res = await fetch(`${BACKEND_URL}/api/admin/stats`, {
                headers: { 'Authorization': `Bearer ${adminToken}` }
            });
            if (res.ok) {
                const s = await res.json();
                document.getElementById('stat-total-messages').textContent = s.totalContacts ?? 0;
                document.getElementById('stat-active-contacts').textContent = s.activeContacts ?? 0;
                const activeTrend = document.getElementById('stat-active-trend');
                if (activeTrend) {
                    const inactive = s.inactiveContacts ?? 0;
                    const total = s.totalContacts ?? ((s.activeContacts ?? 0) + inactive);
                    activeTrend.className = inactive > 0 ? 'trend info' : 'trend positive';
                    activeTrend.innerHTML = `<i class="fa-solid fa-users"></i> ${inactive} inativos · ${total} no total`;
                }
                document.getElementById('stat-escalations').textContent = s.escalations ?? 0;
                // Seletiva: inscritos (achados na planilha) + pendentes (interesse sem inscrição).
                const sel = s.seletiva || {};
                const selInscritos = sel.inscritos ?? 0;
                const selPendentes = sel.pendentes ?? 0;
                const selAgendadas = sel.agendadas ?? 0;
                const selRealizaram = sel.realizaram ?? 0;
                const selMatriculados = sel.matriculados ?? 0;
                const selEl = document.getElementById('stat-seletiva');
                if (selEl) selEl.textContent = selRealizaram + selInscritos + selPendentes + selAgendadas;
                const selTrend = document.getElementById('stat-seletiva-trend');
                if (selTrend) selTrend.innerHTML = `<i class="fa-solid fa-graduation-cap"></i> ${selRealizaram} fizeram a prova · ${selInscritos} inscritos que faltaram · ${selPendentes} pendentes · ${selAgendadas} agendadas · ${selMatriculados} já matriculados`;
                // Entrega do resultado (contacts.seletiva_resultado, scripts/seletiva-resultado.ts).
                const resRecebeu = sel.resultadoRecebeu ?? 0;
                const resNao = sel.resultadoNaoRecebeu ?? 0;
                const resEl = document.getElementById('stat-resultado');
                if (resEl) resEl.textContent = resRecebeu;
                const resTrend = document.getElementById('stat-resultado-trend');
                if (resTrend) {
                    resTrend.className = resNao > 0 ? 'trend negative' : 'trend positive';
                    resTrend.innerHTML = `<i class="fa-solid fa-envelope-open-text"></i> ${resRecebeu} receberam · ${resNao} não receberam`;
                }
                document.getElementById('stat-telegram-errors').textContent = s.escalationMessages ?? 0;
                const trendEl = document.getElementById('stat-telegram-trend');
                if ((s.escalationMessages ?? 0) > 0) {
                    trendEl.className = 'trend negative';
                    trendEl.innerHTML = `<i class="fa-solid fa-circle-exclamation"></i> ${s.escalationMessages} escalações`;
                } else {
                    trendEl.className = 'trend positive';
                    trendEl.innerHTML = '<i class="fa-solid fa-circle-check"></i> Sem escalações';
                }
                // Cache aprendido de intenções (best-effort: campos podem faltar
                // se a migração ainda não rodou — aí fica tudo em 0).
                const learning = s.learning || {};
                const learnActiveEl = document.getElementById('stat-learning-active');
                if (learnActiveEl) learnActiveEl.textContent = learning.activeIntents ?? 0;
                const learnTrendEl = document.getElementById('stat-learning-trend');
                if (learnTrendEl) {
                    const cacheHits = learning.totalCacheHits ?? 0;
                    const candidates = learning.candidateIntents ?? 0;
                    learnTrendEl.innerHTML = `<i class="fa-solid fa-brain"></i> ${cacheHits} acertos · ${candidates} candidatas`;
                }

                // Linha: usa dados do backend. Donut: sobrescrito por loadDonutView logo abaixo.
                renderCharts(s.msgCounts || [0,0,0,0,0,0,0], null, s.days || []);
                loadDonutView(currentDonutView); // async — não bloqueia o retorno
                return;
            }
        } catch (e) {
            console.warn('Backend stats indisponível, tentando Supabase...', e);
        }
    }

    if (!_sb) {
        ['stat-total-messages', 'stat-active-contacts', 'stat-escalations', 'stat-telegram-errors'].forEach(id => {
            document.getElementById(id).textContent = '—';
        });
        document.getElementById('stat-telegram-trend').className = 'trend info';
        document.getElementById('stat-telegram-trend').innerHTML = '<i class="fa-solid fa-plug-circle-xmark"></i> Sem conexão';
        renderCharts([0,0,0,0,0,0,0], {});
        return;
    }

    try {
        const [{ count: totalContacts }, { count: activeContacts }, { count: escalations }, { data: errorLogs }] = await Promise.all([
            _sb.from('contacts').select('*', { count: 'exact', head: true }),
            _sb.from('contacts').select('*', { count: 'exact', head: true }),
            _sb.from('contacts').select('*', { count: 'exact', head: true }).eq('bot_paused', true),
            _sb.from('messages').select('content').ilike('content', '%erro%')
        ]);

        document.getElementById('stat-total-messages').textContent = totalContacts ?? 0;
        document.getElementById('stat-active-contacts').textContent = activeContacts ?? 0;
        document.getElementById('stat-escalations').textContent = escalations ?? 0;

        const telegramErrors = errorLogs ? errorLogs.length : 0;
        document.getElementById('stat-telegram-errors').textContent = telegramErrors;
        const trendEl = document.getElementById('stat-telegram-trend');
        if (telegramErrors > 0) {
            trendEl.className = 'trend negative';
            trendEl.innerHTML = `<i class="fa-solid fa-circle-exclamation"></i> ${telegramErrors} erros`;
        } else {
            trendEl.className = 'trend positive';
            trendEl.innerHTML = '<i class="fa-solid fa-circle-check"></i> Sem erros';
        }

        // Histórico de 7 dias: usuários únicos por dia (não mensagens totais).
        const days = [];
        const msgCounts = [];
        for (let i = 6; i >= 0; i--) {
            const d = new Date();
            d.setDate(d.getDate() - i);
            days.push(d.toLocaleDateString('pt-BR', { weekday: 'short', day: 'numeric' }));
            const start = new Date(d); start.setHours(0,0,0,0);
            const end = new Date(d); end.setHours(23,59,59,999);
            const { data: dayMsgs } = await _sb.from('messages').select('wa_id')
                .eq('role', 'user')
                .gte('created_at', start.getTime()).lte('created_at', end.getTime());
            const uniq = new Set((dayMsgs || []).map(r => r.wa_id).filter(Boolean));
            msgCounts.push(uniq.size);
        }

        renderCharts(msgCounts, null, days);
        loadDonutView(currentDonutView);
    } catch (e) {
        console.error('Erro ao buscar estatísticas:', e);
    }
}

function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

// Arredonda o máximo para um "número bonito" ESTRITAMENTE maior que o pico
// (1, 2, 5 × 10ⁿ), garantindo que o ponto nunca encoste no topo.
// Ex.: 487 → 500, 100 → 200, 30 → 50, 10 → 20, 5 → 10, 0 → 5.
function niceCeiling(value) {
    if (!value || value < 1) return 5;
    const exp = Math.floor(Math.log10(value));
    const pow = Math.pow(10, exp);
    const norm = value / pow; // entre 1 e 10
    let nice;
    if (norm < 2) nice = 2;
    else if (norm < 5) nice = 5;
    else nice = 10;
    return nice * pow;
}

// Ordem fixa das categorias → cores consistentes no donut (Reclamações = âmbar).
const CATEGORY_ORDER = [
    'Mensalidades / Valores', 'Matrículas & Vagas', 'Materiais / Livros',
    'Contatos / Secretaria', 'Horários & Grade', 'Reclamações', 'Outras dúvidas'
];

// Distribuição de assuntos POR CONVERSA (conversation_topics) pro donut.
// Retorna { categoria: nº de conversas } na ordem canônica, ou null se o
// endpoint não estiver disponível (cai pro subjects message-level do /stats).
async function fetchTopicsDistribution() {
    if (!adminToken) return null;
    try {
        const res = await fetch(`${BACKEND_URL}/api/admin/analytics/topics`, {
            headers: { 'Authorization': `Bearer ${adminToken}` }
        });
        if (!res.ok) return null;
        const data = await res.json();
        if (data.unavailable || !Array.isArray(data.distribution) || data.distribution.length === 0) return null;
        const counts = {};
        data.distribution.forEach(d => { counts[d.topic] = Number(d.conversations) || 0; });
        const ordered = {};
        CATEGORY_ORDER.forEach(cat => { ordered[cat] = counts[cat] || 0; });
        // Categorias fora da ordem canônica (defensivo) entram no fim.
        Object.keys(counts).forEach(k => { if (!(k in ordered)) ordered[k] = counts[k]; });
        return ordered;
    } catch (e) { return null; }
}

// Clique numa fatia do donut → abre a aba Conversas filtrada por aquele assunto.
async function drilldownByTopic(topic) {
    if (!adminToken || !topic) return;
    let ids = [];
    try {
        const res = await fetch(`${BACKEND_URL}/api/admin/analytics/topics?topic=${encodeURIComponent(topic)}`, {
            headers: { 'Authorization': `Bearer ${adminToken}` }
        });
        if (res.ok) {
            const data = await res.json();
            ids = (data.conversations || []).map(c => c.wa_id).filter(Boolean);
        }
    } catch (e) { /* segue com lista possivelmente vazia */ }

    topicFilterIds = new Set(ids);
    topicFilterLabel = topic;
    await activateTab('conversas');     // troca aba + carrega contatos
    showTopicFilterBanner(topic, ids.length);
    renderContactsFiltered();
}

// Banner acima da lista informando o filtro ativo, com botão pra limpar.
function showTopicFilterBanner(topic, count) {
    const sidebar = document.querySelector('.contacts-sidebar');
    if (!sidebar) return;
    let banner = document.getElementById('topic-filter-banner');
    if (!banner) {
        banner = document.createElement('div');
        banner.id = 'topic-filter-banner';
        banner.className = 'topic-filter-banner';
        const list = document.getElementById('contacts-list-container');
        sidebar.insertBefore(banner, list);
    }
    banner.innerHTML =
        `<span><i class="fa-solid fa-filter"></i> ${escapeHtml(topic)} · ${count} ${count === 1 ? 'conversa' : 'conversas'}</span>` +
        `<button id="clear-topic-filter" title="Limpar filtro" aria-label="Limpar filtro"><i class="fa-solid fa-xmark"></i></button>`;
    banner.querySelector('#clear-topic-filter').addEventListener('click', clearTopicFilter);
}

function clearTopicFilter() {
    topicFilterIds = null;
    topicFilterLabel = null;
    const banner = document.getElementById('topic-filter-banner');
    if (banner) banner.remove();
    renderContactsFiltered();
}

// =====================================================================
// DONUT — 3 VISÕES ALTERNÁVEIS (Intenções | Unidades | Segmento)
// =====================================================================

// PostgREST corta TODO select em 1000 linhas (max_rows) — sem erro e sem aviso.
// O donut lia só as 1000 primeiras linhas de `contacts` e mostrava menos
// contatos do que existem: com 1.382 contatos, "Matrícula" aparecia como 457 em
// vez de 622. Contagem agora vem do banco (count exact, head), que não tem teto
// e trafega só o número. Mesma raiz do teto de 1000 conversas na Central.
async function countContactsBy(column, value) {
    if (!_sb) return 0;
    const { count } = await _sb.from('contacts').select('*', { count: 'exact', head: true }).eq(column, value);
    return count || 0;
}

// A Seletiva NÃO cabe na `tag`: a tag guarda a intenção da ÚLTIMA mensagem e é
// sobrescrita (quem falou da Seletiva e depois perguntou a mensalidade vira
// "matricula"), enquanto contacts.seletiva_status (inscrito/pendente) só sobe e
// inclui quem veio da planilha e nunca falou no WhatsApp. Por isso o donut
// mostrava 257 na fatia Seletiva enquanto o card mostrava 530 interessados.
// Agora a fatia Seletiva vem do status, e as outras descontam quem já está nela
// — senão o mesmo contato apareceria em duas fatias.
async function countIntencao(tag) {
    if (!_sb) return 0;
    const { count } = await _sb.from('contacts')
        .select('*', { count: 'exact', head: true })
        .eq('tag', tag).is('seletiva_status', null);
    return count || 0;
}

async function countSeletivaInteressados() {
    if (!_sb) return 0;
    const { count: comStatus } = await _sb.from('contacts')
        .select('*', { count: 'exact', head: true })
        .not('seletiva_status', 'is', null).neq('seletiva_status', 'matriculado');
    // Cinto de segurança: tag de Seletiva sem status (gravação do status falhou)
    // continua na fatia em vez de sumir do painel.
    const { count: soTag } = await _sb.from('contacts')
        .select('*', { count: 'exact', head: true })
        .eq('tag', 'seletiva').is('seletiva_status', null);
    return (comStatus || 0) + (soTag || 0);
}

async function countsByColumn(column, keys) {
    const counts = {};
    await Promise.all(keys.map(async (k) => { counts[k] = await countContactsBy(column, k); }));
    return counts;
}

// Lê a tabela inteira em páginas de 1000 (o teto do PostgREST) em vez de parar
// calada na primeira página. `tweak` aplica filtro/ordenação na query da página.
async function pagedSelect(table, columns, tweak) {
    if (!_sb) return [];
    const PAGE = 1000;
    const out = [];
    for (let from = 0; ; from += PAGE) {
        let q = _sb.from(table).select(columns).range(from, from + PAGE - 1);
        if (tweak) q = tweak(q);
        const { data, error } = await q;
        if (error) return out;
        const batch = data || [];
        out.push(...batch);
        if (batch.length < PAGE) return out;
    }
}

// IDs para o drill-down: paginado, senão o filtro da fila parava nos mesmos 1000.
async function contactIdsBy(column, value) {
    if (!_sb) return null;
    const rows = await pagedSelect('contacts', 'wa_id', (q) => q.eq(column, value));
    return rows.map(r => r.wa_id).filter(Boolean);
}

// Rótulo do donut → valor que o webhook grava em contacts.segment_tag
// (detectNivel do intent-router). Os mesmos valores do filtro "Segmento".
const SEGMENT_TAG_POR_ROTULO = {
    Infantil: 'Educação Infantil',
    'Fundamental I': 'Fundamental 1',
    'Fundamental II': 'Fundamental 2',
    'Médio': 'Ensino Médio',
    Militar: 'Preparatório Militar',
    Eixo: 'Pré-Enem',
};

const DONUT_CONFIGS = {
    intencoes: {
        subtitle: 'Intenção do contato (Seletiva = inscritos + pendentes + agendadas)',
        colors: {
            matricula:        '#C8202E',
            rematricula:      '#E86A73',
            seletiva:         '#F59E0B',
            eixo:             '#3B82F6',
            esporte:          '#10B981',
        },
        labels: { matricula: 'Matrícula', rematricula: 'Rematrícula', seletiva: 'Seletiva', eixo: 'Eixo', esporte: 'Esporte' },
        fetch: async () => {
            const counts = {};
            const outras = ['matricula', 'rematricula', 'eixo', 'esporte'];
            await Promise.all(outras.map(async (k) => { counts[k] = await countIntencao(k); }));
            counts.seletiva = await countSeletivaInteressados();
            return counts;
        },
        drilldown: async (label) => {
            if (!_sb) return null;
            const rawKey = Object.entries(DONUT_CONFIGS.intencoes.labels).find(([, v]) => v === label)?.[0] || label;
            if (rawKey === 'seletiva') {
                const comStatus = await pagedSelect('contacts', 'wa_id', (q) => q.not('seletiva_status', 'is', null).neq('seletiva_status', 'matriculado'));
                const soTag = await pagedSelect('contacts', 'wa_id', (q) => q.eq('tag', 'seletiva').is('seletiva_status', null));
                return [...new Set([...comStatus, ...soTag].map(r => r.wa_id).filter(Boolean))];
            }
            const rows = await pagedSelect('contacts', 'wa_id', (q) => q.eq('tag', rawKey).is('seletiva_status', null));
            return rows.map(r => r.wa_id).filter(Boolean);
        }
    },
    unidades: {
        subtitle: 'Distribuição por unidade de interesse',
        colors: { AM: '#C8202E', BC: '#F59E0B', CN: '#3B82F6' },
        labels: { AM: 'Augusto Montenegro', BC: 'Batista Campos', CN: 'Cidade Nova' },
        fetch: async () => countsByColumn('unit_tag', ['AM', 'BC', 'CN']),
        drilldown: async (label) => {
            if (!_sb) return null;
            const rawKey = Object.entries(DONUT_CONFIGS.unidades.labels).find(([, v]) => v === label)?.[0] || label;
            return contactIdsBy('unit_tag', rawKey);
        }
    },
    segmento: {
        subtitle: 'Nível escolar por contato',
        colors: {
            Infantil:         '#EC4899',
            'Fundamental I':  '#F59E0B',
            'Fundamental II': '#EF4444',
            'Médio':          '#8B5CF6',
            // Verde militar — o cinza antigo lia como "não identificado".
            'Militar':        '#166534',
            'Eixo':           '#3B82F6',
        },
        labels: null,
        // Antes reclassificava as mensagens de cliente no navegador: além do teto
        // de 1000 linhas (de 6.451 mensagens), contava MENSAGEM e não contato, e
        // divergia do filtro "Segmento" da fila. Agora lê o segment_tag que o
        // webhook carimba no contato — mesma fonte do filtro.
        fetch: async () => {
            const counts = {};
            const pares = Object.entries(SEGMENT_TAG_POR_ROTULO);
            await Promise.all(pares.map(async ([rotulo, tag]) => { counts[rotulo] = await countContactsBy('segment_tag', tag); }));
            return counts;
        },
        drilldown: async (label) => {
            const tag = SEGMENT_TAG_POR_ROTULO[label];
            return tag ? contactIdsBy('segment_tag', tag) : null;
        }
    }
};

async function loadDonutView(view) {
    currentDonutView = view;
    document.querySelectorAll('.donut-pill').forEach(btn => btn.classList.toggle('active', btn.dataset.view === view));
    const cfg = DONUT_CONFIGS[view];
    const subtitleEl = document.getElementById('donut-subtitle');
    if (subtitleEl) subtitleEl.textContent = cfg.subtitle;
    if (!chartSubjects) return;
    try {
        const raw = await cfg.fetch();
        const entries = Object.entries(raw).filter(([, v]) => v > 0);
        if (!entries.length) return;
        const displayLabel = (key) => cfg.labels ? (cfg.labels[key] || key) : key;
        const labels = entries.map(([k]) => displayLabel(k));
        const data   = entries.map(([, v]) => v);
        const colors = entries.map(([k]) => cfg.colors[k] || '#9CA3AF');
        chartSubjects.data.labels = labels;
        chartSubjects.data.datasets[0].data = data;
        chartSubjects.data.datasets[0].backgroundColor = colors;
        chartSubjects.update('none');
    } catch (e) { /* sem dados, mantém o estado atual */ }
}

async function drilldownByView(rawLabel) {
    if (!rawLabel) return;
    // Atendente de unidade não alterna unidade via clique no donut.
    if (window.LOCKED_UNIT && currentDonutView === 'unidades') return;
    const cfg = DONUT_CONFIGS[currentDonutView];
    if (cfg && cfg.drilldown) {
        const ids = await cfg.drilldown(rawLabel);
        if (ids === null) return; // sem conexão ao Supabase — sem filtro
        topicFilterIds = new Set(ids);
        topicFilterLabel = rawLabel;
        await activateTab('conversas');
        showTopicFilterBanner(rawLabel, ids.length);
        renderContactsFiltered();
    }
    // segmento: sem drilldown por ora (dados de msg, não por contato)
}

function renderCharts(msgCounts, subjects, days) {
    if (!window.Chart) return;

    if (!days) {
        days = [];
        for (let i = 6; i >= 0; i--) {
            const d = new Date(); d.setDate(d.getDate() - i);
            days.push(d.toLocaleDateString('pt-BR', { weekday: 'short', day: 'numeric' }));
        }
    }

    // Skip re-render if data didn't change (avoids flicker during 2s polling).
    const signature = JSON.stringify({ msgCounts, subjects, days });
    if (chartConversations && chartSubjects && lastChartData && lastChartData._sig === signature) {
        return;
    }
    lastChartData = { msgCounts, subjects, days, _sig: signature };

    // If charts already exist, just update their data in place — no destroy/recreate.
    if (chartConversations && chartSubjects) {
        chartConversations.data.labels = days;
        chartConversations.data.datasets[0].data = msgCounts || [];
        const maxIn = Math.max(0, ...(msgCounts || [0]));
        const ceil  = niceCeiling(maxIn);
        chartConversations.options.scales.y.max = ceil;
        chartConversations.options.scales.y.ticks.stepSize = Math.max(1, Math.round(ceil / 10));
        chartConversations.update('none');

        const subjectEntries = subjects ? Object.entries(subjects) : [];
        const subjectLabels  = subjectEntries.map(([k]) => k);
        const subjectData    = subjectEntries.map(([, v]) => v);
        chartSubjects.data.labels = subjectLabels;
        chartSubjects.data.datasets[0].data = subjectData;
        chartSubjects.update('none');
        return;
    }

    if (chartConversations) { chartConversations.destroy(); chartConversations = null; }
    if (chartSubjects) { chartSubjects.destroy(); chartSubjects = null; }

    const tickColor   = cssVar('--text-secondary');
    const gridColor   = cssVar('--border-color');
    const legendColor = cssVar('--text-primary');

    const ctx1 = document.getElementById('chart-conversations').getContext('2d');
    chartConversations = new Chart(ctx1, {
        type: 'line',
        data: {
            labels: days,
            datasets: [{
                label: 'Contatos',
                data: msgCounts || [],
                borderColor: '#C8202E',
                backgroundColor: 'rgba(200,32,46,0.08)',
                borderWidth: 3,
                fill: true,
                tension: 0.4,
                pointBackgroundColor: '#C8202E',
                pointBorderColor: '#fff',
                pointRadius: 4
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: {
                x: { grid: { color: gridColor }, ticks: { color: tickColor } },
                y: (() => {
                    const maxIn = Math.max(0, ...(msgCounts || [0]));
                    const ceil  = niceCeiling(maxIn);
                    return {
                        grid: { color: gridColor },
                        ticks: {
                            color: tickColor,
                            stepSize: Math.max(1, Math.round(ceil / 10)),
                            precision: 0,
                            callback: (v) => Number.isInteger(v) ? v : null
                        },
                        beginAtZero: true,
                        min: 0,
                        max: ceil
                    };
                })()
            }
        }
    });

    const subjectEntries = subjects ? Object.entries(subjects) : [];
    const subjectLabels  = subjectEntries.map(([k]) => k);
    const subjectData    = subjectEntries.map(([, v]) => v);
    const isDark = document.documentElement.classList.contains('dark');
    // 7 cores: 5 tons de vermelho do tema, âmbar pra Reclamações, cinza pra Outras dúvidas.
    const pieColors = ['#C8202E','#E03C49','#E86A73','#F09AA0','#F8CDD0','#F59E0B', isDark ? '#555555' : '#9CA3AF'];

    // Mobile: legenda à direita com rótulos longos espremia o donut até sumir.
    // Em tela estreita joga a legenda pra baixo (donut usa a largura toda).
    const ctx2 = document.getElementById('chart-subjects').getContext('2d');
    chartSubjects = new Chart(ctx2, {
        type: 'doughnut',
        data: {
            labels: subjectLabels,
            datasets: [{ data: subjectData, backgroundColor: pieColors, borderWidth: 0 }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            // Clique numa fatia → filtra conversas por tag/unidade/segmento.
            onClick: (evt, elements) => {
                if (!elements || elements.length === 0) return;
                const label = chartSubjects.data.labels[elements[0].index];
                if (label) drilldownByView(label);
            },
            onHover: (evt, elements) => {
                evt.native.target.style.cursor = elements.length ? 'pointer' : 'default';
            },
            plugins: {
                legend: {
                    position: 'bottom',
                    labels: {
                        color: legendColor,
                        font: { family: 'Quicksand', size: 12, weight: '600' },
                        padding: 12,
                        boxWidth: 12,
                        usePointStyle: true
                    }
                }
            },
            cutout: '66%'
        }
    });
}

// 6. CONVERSAS — dados reais do Supabase
let allContacts = [];
let activeContact = null;
// Nós de contato reaproveitados entre renders (evita reconstruir a lista toda
// a cada evento → sem flicker, sem perder clique/scroll).
let contactNodes = {};
// Ids das mensagens já desenhadas na conversa aberta (append incremental).
let renderedMsgIds = new Set();
// Paginação do histórico: cursor da mensagem mais antiga já carregada,
// se ainda há histórico anterior, e trava anti-corrida ao carregar mais.
let chatOldestTs = null;
let chatHasMore = false;
let chatLoadingMore = false;

// --- Helpers de render seguros ---
function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
}
function contactInitials(name) {
    return (String(name || '?').trim().split(/\s+/).map(n => n[0] || '').join('').substring(0, 2).toUpperCase()) || '?';
}
function truncate(s, n) {
    s = String(s || '');
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
// created_at pode vir como epoch ms (número/numérico) OU ISO string — normaliza.
function tsNum(v) {
    if (v == null) return 0;
    if (typeof v === 'number') return v;
    if (/^\d+$/.test(v)) return parseInt(v, 10);
    const d = Date.parse(v);
    return isNaN(d) ? 0 : d;
}
function fmtTime(v) {
    const t = tsNum(v);
    if (!t) return '';
    return new Date(t).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}
function autoGrow(el) {
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 140) + 'px';
}
function showToast(msg) {
    let t = document.getElementById('admin-toast');
    if (!t) {
        t = document.createElement('div');
        t.id = 'admin-toast';
        t.className = 'admin-toast';
        document.body.appendChild(t);
    }
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(t._timer);
    t._timer = setTimeout(() => t.classList.remove('show'), 4000);
}

async function loadConversationsTab() {
    await loadContactsList();
}

async function loadContactsList() {
    const listContainer = document.getElementById('contacts-list-container');
    if (!listContainer) return;
    listContainer.innerHTML = '<div class="loading-spinner">Carregando contatos...</div>';

    // Try backend API first (reads from SQLite — always reliable)
    if (adminToken && BACKEND_URL !== undefined) {
        try {
            const res = await fetch(`${BACKEND_URL}/api/admin/contacts`, {
                headers: { 'Authorization': `Bearer ${adminToken}` }
            });
            if (res.ok) {
                const { contacts } = await res.json();
                allContacts = contacts || [];
                renderContactsFiltered();
                return;
            }
        } catch (e) {
            console.warn('Backend API indisponível, tentando Supabase...', e);
        }
    }

    // Fallback: Supabase
    if (!_sb) {
        listContainer.innerHTML = '<div class="no-records">Nenhum contato ainda.<br>Configure o Supabase ou inicie o servidor backend para ver as conversas.</div>';
        return;
    }
    try {
        // Backfill no client: cria rows em `contacts` pra wa_ids que existem em
        // `messages` mas não em `contacts` (caso ADMIN_TOKEN esteja torto e o
        // backend nunca tenha rodado o backfill server-side em api/admin/contacts.ts).
        const { data: msgRows } = await _sb
            .from('messages')
            .select('wa_id, created_at')
            .order('created_at', { ascending: false });
        const existing = await pagedSelect('contacts', 'wa_id');
        const existingSet = new Set(existing.map(c => c.wa_id));
        const seen = new Set();
        const orphans = [];
        for (const m of msgRows || []) {
            if (!m.wa_id || seen.has(m.wa_id)) continue;
            seen.add(m.wa_id);
            if (!existingSet.has(m.wa_id)) {
                orphans.push({ wa_id: m.wa_id, bot_paused: false, last_seen_at: m.created_at });
            }
        }
        if (orphans.length > 0) {
            await _sb.from('contacts').insert(orphans);
        }

        allContacts = await pagedSelect('contacts', '*', (q) =>
            q.order('last_seen_at', { ascending: false, nullsFirst: false }));
        renderContactsFiltered();
    } catch (err) {
        console.error('Erro ao carregar contatos:', err);
        listContainer.innerHTML = '<div class="error-msg">Erro ao carregar contatos.</div>';
    }
}

// Drill-down de assunto: quando ativo, a lista de conversas mostra só os
// contatos daquele tópico. Sobrevive aos refreshes de tempo real porque todos
// passam por renderContactsFiltered().
let topicFilterIds = null;   // Set<wa_id> ou null
let topicFilterLabel = null;

// Filtros da fila de conversas. Todos combinam entre si (E, não OU) e
// convivem com a busca textual e com o drill-down de assunto do donut.
// Guardados em memória: os refreshes de tempo real passam todos por
// renderContactsFiltered(), então o filtro sobrevive ao polling.
const contactFilters = { unidade: '', segmento: '', interesse: '', temperatura: '', seletiva: '' };

// Seletiva: "interessados" = qualquer status; "resultado-*" olha a entrega do
// resultado (seletiva_resultado); os outros casam o status.
function matchSeletiva(c, filtro) {
    if (filtro === 'interessados') return !!c.seletiva_status && c.seletiva_status !== 'matriculado';
    if (filtro === 'resultado-recebeu') return c.seletiva_resultado === 'recebeu';
    if (filtro === 'resultado-nao-recebeu') return c.seletiva_resultado === 'nao_recebeu';
    return c.seletiva_status === filtro;
}

// Liga os selects. Atendente de unidade não escolhe unidade: o select some e
// o filtro fica preso na dela — mesma regra que já vale no donut e em Produtos.
function setupContactFilters() {
    const unidadeSel = document.getElementById('filter-unidade');
    if (window.LOCKED_UNIT) {
        contactFilters.unidade = window.LOCKED_UNIT;
        if (unidadeSel) unidadeSel.hidden = true;
    }
    [['filter-unidade', 'unidade'], ['filter-segmento', 'segmento'],
     ['filter-interesse', 'interesse'], ['filter-temperatura', 'temperatura'],
     ['filter-seletiva', 'seletiva']
    ].forEach(([id, key]) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('change', () => {
            contactFilters[key] = el.value;
            renderContactsFiltered();
        });
    });
    const clearBtn = document.getElementById('filter-clear');
    if (clearBtn) clearBtn.addEventListener('click', () => {
        ['segmento', 'interesse', 'temperatura', 'seletiva'].forEach(k => { contactFilters[k] = ''; });
        // Unidade só volta pra "todas" se a usuária puder escolher.
        if (!window.LOCKED_UNIT) contactFilters.unidade = '';
        ['filter-unidade', 'filter-segmento', 'filter-interesse', 'filter-temperatura', 'filter-seletiva']
            .forEach(id => { const el = document.getElementById(id); if (el && !el.hidden) el.value = ''; });
        renderContactsFiltered();
    });
}

// Renderiza a lista aplicando busca textual + filtro de assunto + os 5
// filtros da fila (unidade, segmento, interesse, temperatura, seletiva).
function renderContactsFiltered() {
    const searchInput = document.getElementById('contact-search');
    const query = searchInput ? searchInput.value.toLowerCase() : '';
    let list = allContacts;
    if (topicFilterIds) list = list.filter(c => topicFilterIds.has(c.wa_id));
    if (contactFilters.unidade)    list = list.filter(c => c.unit_tag === contactFilters.unidade);
    if (contactFilters.segmento)   list = list.filter(c => c.segment_tag === contactFilters.segmento);
    if (contactFilters.interesse)  list = list.filter(c => c.tag === contactFilters.interesse);
    if (contactFilters.temperatura) list = list.filter(c => c.temperature === contactFilters.temperatura);
    if (contactFilters.seletiva)   list = list.filter(c => matchSeletiva(c, contactFilters.seletiva));
    if (query) list = list.filter(c =>
        (c.wa_id && c.wa_id.toLowerCase().includes(query)) ||
        (c.name && c.name.toLowerCase().includes(query)));

    // Botão "Limpar" só aparece quando há filtro ativo que dê pra limpar.
    const clearBtn = document.getElementById('filter-clear');
    if (clearBtn) {
        const ativos = ['segmento', 'interesse', 'temperatura', 'seletiva'].some(k => contactFilters[k])
            || (!window.LOCKED_UNIT && !!contactFilters.unidade);
        clearBtn.hidden = !ativos;
    }
    renderContactsList(list);
}

// Render incremental: reaproveita os nós existentes, atualiza só o conteúdo e
// reordena (mais recente no topo). Sem innerHTML='' na lista toda → sem flicker.
function renderContactsList(contacts) {
    const listContainer = document.getElementById('contacts-list-container');
    if (!listContainer) return;

    if (!contacts || contacts.length === 0) {
        contactNodes = {};
        listContainer.innerHTML = '<div class="no-records">Nenhum contato ainda.<br>As conversas aparecerão aqui quando chegarem pelo WhatsApp.</div>';
        return;
    }

    // Limpa placeholders (loading/erro/vazio) antes do primeiro render real.
    if (listContainer.querySelector('.no-records, .loading-spinner, .error-msg')) {
        listContainer.innerHTML = '';
        contactNodes = {};
    }

    const sorted = [...contacts].sort(
        (a, b) => tsNum(b.last_message_at ?? b.last_seen_at) - tsNum(a.last_message_at ?? a.last_seen_at)
    );

    const present = new Set();
    sorted.forEach(contact => {
        const wid = contact.wa_id;
        present.add(wid);
        let item = contactNodes[wid];
        if (!item) {
            item = document.createElement('div');
            item.className = 'contact-item';
            item.setAttribute('data-id', wid);
            item.addEventListener('click', () => openChat(wid));
            contactNodes[wid] = item;
        }
        updateContactNode(item, contact);
        listContainer.appendChild(item); // re-append reordena sem recriar o nó
    });

    // Remove nós de contatos que sumiram.
    Object.keys(contactNodes).forEach(id => {
        if (!present.has(id)) {
            contactNodes[id].remove();
            delete contactNodes[id];
        }
    });
}

// Tag de intenção → rótulo + classe de cor (selo ao lado do nome).
function tagInfo(tag) {
    switch (tag) {
        case 'matricula': return { label: 'Matrícula', cls: 'itag-matricula' };
        case 'rematricula': return { label: 'Rematrícula', cls: 'itag-rematricula' };
        case 'seletiva': return { label: 'Seletiva', cls: 'itag-seletiva' };
        case 'eixo': return { label: 'Eixo', cls: 'itag-eixo' };
        case 'esporte': return { label: 'Esporte', cls: 'itag-esporte' };
        default: return null;
    }
}

// Temperatura → selo de PRIORIDADE (não é intenção, por isso não entra no
// donut). Carimbada pelo job /api/jobs/temperature, de hora em hora.
//   quente = conversou, recebeu link e parou → é quem vale ligar hoje
//   morno  = conversou mas parou antes do link
//   frio   = mandou uma mensagem e sumiu
function tempInfo(t) {
    switch (t) {
        case 'quente': return { label: '🔥', title: 'Quente — recebeu link e parou. Prioridade de contato.', cls: 'temp-quente' };
        case 'morno':  return { label: '🟡', title: 'Morno — conversou mas parou antes de receber link.', cls: 'temp-morno' };
        case 'frio':   return { label: '🧊', title: 'Frio — mandou uma mensagem e não respondeu mais.', cls: 'temp-frio' };
        default: return null;
    }
}

// Rótulo do selo por seletiva_status. "agendada" = chegou depois do fim das
// inscrições e espera o agendamento do teste (Seletiva encerrada em 25/09/2026).
// "matriculado" = aluno na lista de matrículas 2027: saiu da Seletiva.
const SELETIVA_SELO = { matriculado: 'Matriculado', realizou: 'Seletivas realizaram', inscrito: 'Seletiva · inscrito', pendente: 'Seletiva · pendente', agendada: 'Seletivas agendadas' };
// Selo da entrega do resultado (seletiva_resultado), ao lado do status.
const RESULTADO_SELO = { recebeu: 'Resultado recebido', nao_recebeu: 'Resultado não recebido' };

// Selos da lista: intenção + status da Seletiva (seletiva_status). Com status,
// o selo combinado substitui o "Seletiva" solto da intenção, pra não repetir.
function tagsHtml(contact) {
    // Matriculado: só esse selo — intenção e resultado da Seletiva já não importam.
    if (contact.seletiva_status === 'matriculado') return `<span class="itag itag-sel-matriculado">${SELETIVA_SELO.matriculado}</span>`;
    const sel = SELETIVA_SELO[contact.seletiva_status] ? contact.seletiva_status : null;
    const ti = tagInfo(contact.tag);
    const intent = ti && !(sel && contact.tag === 'seletiva') ? `<span class="itag ${ti.cls}">${ti.label}</span>` : '';
    const selHtml = sel ? `<span class="itag itag-sel-${sel}">${SELETIVA_SELO[sel]}</span>` : '';
    const res = RESULTADO_SELO[contact.seletiva_resultado] ? contact.seletiva_resultado : null;
    const resHtml = res ? `<span class="itag itag-res-${res}">${RESULTADO_SELO[res]}</span>` : '';
    return intent + selHtml + resHtml;
}

function updateContactNode(item, contact) {
    const displayName = contact.name || contact.wa_id;
    const tagHtml = tagsHtml(contact);
    const utHtml = contact.unit_tag ? `<span class="utag utag-${String(contact.unit_tag).toLowerCase()}">${escapeHtml(contact.unit_tag)}</span>` : '';
    const tp = tempInfo(contact.temperature);
    const tempHtml = tp ? `<span class="ctemp ${tp.cls}" title="${tp.title}">${tp.label}</span>` : '';
    const badge = contact.bot_paused
        ? '<span class="bot-badge-paused"><i class="fa-solid fa-headset"></i> Humano</span>'
        : '<span class="bot-badge-active"><i class="fa-solid fa-robot"></i> Bot</span>';
    const hasPreview = contact.last_message != null && contact.last_message !== '';
    const previewText = hasPreview
        ? (contact.last_message_role && contact.last_message_role !== 'user' ? 'Você: ' : '') + escapeHtml(truncate(contact.last_message, 38))
        : escapeHtml(contact.phone || contact.wa_id);
    const time = contact.last_message_at ? fmtTime(contact.last_message_at) : '';
    const unread = contact.needs_reply ? '<span class="contact-unread" title="Aguardando resposta"></span>' : '';

    item.classList.toggle('active', contact.wa_id === activeContactId);
    item.classList.toggle('needs-reply', !!contact.needs_reply);
    item.innerHTML = `
        <div class="contact-avatar">${escapeHtml(contactInitials(displayName))}</div>
        <div class="contact-details">
            <div class="contact-header"><h4>${escapeHtml(displayName)}</h4>${tempHtml}${tagHtml}${utHtml}<span class="contact-time">${time}</span></div>
            <div class="contact-meta"><p class="contact-preview">${previewText}</p>${unread}${badge}</div>
        </div>`;
}

// Abre a conversa (e, no mobile, troca a lista pela janela de chat).
function openChat(waId) {
    const contact = allContacts.find(c => c.wa_id === waId);
    if (!contact) return;
    activeContactId = waId;
    activeContact = contact;
    document.querySelectorAll('.contact-item').forEach(i =>
        i.classList.toggle('active', i.getAttribute('data-id') === waId)
    );
    const wrapper = document.querySelector('.conversations-wrapper');
    if (wrapper) wrapper.classList.add('chat-open');
    loadActiveChat(contact);
}

// Volta pra lista (usado pelo botão de voltar no mobile).
function closeChat() {
    const wrapper = document.querySelector('.conversations-wrapper');
    if (wrapper) wrapper.classList.remove('chat-open');
}

function filterContacts() {
    renderContactsFiltered();
}

// Busca uma página do histórico (backend server-side primeiro, _sb depois).
// before = cursor (created_at) pra carregar mensagens mais antigas; null = recentes.
// Retorna { messages: [ascendente], hasMore }.
async function fetchMessagesPage(waId, before = null) {
    if (adminToken && BACKEND_URL !== undefined) {
        try {
            const qs = before != null ? `?limit=50&before=${encodeURIComponent(before)}` : '?limit=50';
            const res = await fetch(`${BACKEND_URL}/api/admin/contacts/${encodeURIComponent(waId)}/messages${qs}`, {
                headers: { 'Authorization': `Bearer ${adminToken}` }
            });
            if (res.ok) {
                const data = await res.json();
                return { messages: data.messages || [], hasMore: !!data.hasMore };
            }
        } catch (e) { /* cai pro supabase */ }
    }
    if (_sb) {
        try {
            // Fallback direto no Supabase: traz tudo de uma vez (sem paginação).
            const { data, error } = await _sb
                .from('messages').select('id, wa_id, role, content, created_at, media_type, media_url, media_mime, media_filename').eq('wa_id', waId).order('created_at', { ascending: true });
            if (!error) return { messages: data || [], hasMore: false };
        } catch (e) { console.error('Erro ao carregar mensagens do Supabase:', e); }
    }
    return { messages: [], hasMore: false };
}

// Wrapper compatível: refresh em realtime só precisa das mensagens recentes.
async function fetchMessages(waId) {
    return (await fetchMessagesPage(waId)).messages;
}

// Insere mensagens MAIS ANTIGAS no topo preservando a posição de rolagem.
function prependOlderMessages(box, messages) {
    const visible = messages.filter(m => m.role !== 'tool' && m.role !== 'system');
    if (visible.length === 0) return;
    const prevHeight = box.scrollHeight;
    const prevTop = box.scrollTop;
    const frag = document.createDocumentFragment();
    visible.forEach(m => {
        const tmp = document.createElement('div');
        appendBubble(tmp, m);
        const node = tmp.firstChild;
        frag.appendChild(node);
        if (m.id != null) renderedMsgIds.add(String(m.id));
    });
    box.insertBefore(frag, box.firstChild);
    // Mantém o usuário olhando pra mesma mensagem (compensa a altura inserida).
    box.scrollTop = prevTop + (box.scrollHeight - prevHeight);
}

// Carrega o lote anterior ao rolar pro topo do chat.
async function loadOlderMessages() {
    if (chatLoadingMore || !chatHasMore || !activeContactId || chatOldestTs == null) return;
    chatLoadingMore = true;
    const box = document.getElementById('chat-messages-box');
    try {
        const { messages, hasMore } = await fetchMessagesPage(activeContactId, chatOldestTs);
        if (messages.length > 0) {
            chatOldestTs = messages[0].created_at;
            prependOlderMessages(box, messages);
        }
        chatHasMore = hasMore;
    } finally {
        chatLoadingMore = false;
    }
}

function buildBubbleMedia(msg) {
    if (!msg.media_type || !msg.media_url) return '';
    const url = escapeHtml(msg.media_url);
    const t = msg.media_type;
    if (t === 'image' || t === 'sticker') {
        return `<a href="${url}" target="_blank" rel="noopener"><img class="bubble-media-img" src="${url}" alt="Imagem" loading="lazy"></a>`;
    }
    if (t === 'video') {
        return `<video class="bubble-media-video" controls preload="none"><source src="${url}" type="${escapeHtml(msg.media_mime || 'video/mp4')}"></video>`;
    }
    if (t === 'audio') {
        return `<audio class="bubble-media-audio" controls preload="none"><source src="${url}" type="${escapeHtml(msg.media_mime || 'audio/ogg')}"></audio>`;
    }
    if (t === 'document') {
        const name = escapeHtml(msg.media_filename || 'Arquivo');
        return `<a class="bubble-doc-link" href="${url}" target="_blank" rel="noopener" download><i class="fa-solid fa-file-arrow-down"></i><span>${name}</span></a>`;
    }
    return '';
}

function appendBubble(box, msg) {
    const el = document.createElement('div');
    el.className = `chat-bubble-container ${msg.role === 'user' ? 'user' : 'bot'}`;
    if (msg.id != null) el.setAttribute('data-mid', String(msg.id));
    const mediaHtml = buildBubbleMedia(msg);
    // Mostrar caption/texto só se for diferente do placeholder automático gerado pelo webhook
    const autoPlaceholders = /^\[(imagem|vídeo|áudio|sticker|documento|arquivo)/i;
    const showText = msg.content && (!mediaHtml || !autoPlaceholders.test(msg.content));
    const textHtml = showText ? `<p class="bubble-text">${escapeHtml(msg.content)}</p>` : '';
    // Em mensagens enviadas por humano (takeover), mostra quem respondeu.
    const agentLabel = (msg.role !== 'user' && msg.agent_name) ? `<span class="msg-agent">— ${escapeHtml(msg.agent_name)}</span>` : '';
    el.innerHTML = `<div class="chat-bubble">${mediaHtml}${textHtml}<span class="bubble-time">${fmtTime(msg.created_at)}</span>${agentLabel}</div>`;
    box.appendChild(el);
}

function renderMessagesFull(box, messages) {
    box.innerHTML = '';
    renderedMsgIds = new Set();
    const visible = messages.filter(m => m.role !== 'tool' && m.role !== 'system');
    if (visible.length > 0) chatOldestTs = visible[0].created_at;
    visible.forEach(m => {
        appendBubble(box, m);
        if (m.id != null) renderedMsgIds.add(String(m.id));
    });
    box.scrollTop = box.scrollHeight;
}

async function loadActiveChat(contact) {
    const headerInfo = document.getElementById('chat-header-info');
    const messagesBox = document.getElementById('chat-messages-box');
    if (!headerInfo || !messagesBox) return;

    headerInfo.style.display = 'flex';
    const composer = document.getElementById('chat-composer');
    if (composer) composer.style.display = 'flex';

    const displayName = contact.name || contact.wa_id;
    document.getElementById('chat-user-name').textContent = displayName;
    document.getElementById('chat-user-phone').textContent = contact.phone || contact.wa_id;
    document.getElementById('chat-user-avatar').textContent = contactInitials(displayName);
    updateBotButtonUI(contact.bot_paused);
    apply24hWarning(contact);

    messagesBox.innerHTML = '<div class="loading-spinner">Carregando histórico...</div>';
    renderedMsgIds = new Set();
    chatOldestTs = null;
    chatHasMore = false;
    chatLoadingMore = false;

    const { messages, hasMore } = await fetchMessagesPage(contact.wa_id);
    const visible = messages.filter(m => m.role !== 'tool' && m.role !== 'system');
    if (visible.length === 0) {
        messagesBox.innerHTML = '<div class="chat-placeholder"><i class="fa-solid fa-comments"></i><h3>Nenhuma mensagem</h3><p>Este contato ainda não enviou mensagens.</p></div>';
        return;
    }
    chatHasMore = hasMore;
    renderMessagesFull(messagesBox, messages);
}

// ---- Gravação de áudio ----

function _audioMimeType() {
    // Ordem de preferência: formatos que o WhatsApp aceita via link primeiro.
    // audio/mp4 funciona no Chrome; audio/ogg no Firefox; webm é fallback
    // (WhatsApp não suporta webm por link, mas tentamos com aviso).
    for (const t of ['audio/ogg;codecs=opus','audio/mp4','audio/ogg','audio/webm;codecs=opus','audio/webm']) {
        if (MediaRecorder.isTypeSupported(t)) return t;
    }
    return '';
}

function _audioExt(mimeType) {
    if (mimeType.includes('mp4')) return 'mp4';
    if (mimeType.includes('ogg')) return 'ogg';
    return 'webm';
}

function toggleAudioRecording() {
    if (_mediaRecorder && _mediaRecorder.state === 'recording') {
        _stopAudioRecording();
    } else {
        _startAudioRecording();
    }
}

function _startAudioRecording() {
    if (!activeContactId) return;
    if (is24hClosed(activeContact)) { showToast('Janela de 24h encerrada — aguarde o cliente escrever.'); return; }
    navigator.mediaDevices.getUserMedia({ audio: true }).then(stream => {
        _audioChunks = [];
        const mime = _audioMimeType();
        _mediaRecorder = new MediaRecorder(stream, mime ? { mimeType: mime } : {});
        _mediaRecorder.ondataavailable = e => { if (e.data.size > 0) _audioChunks.push(e.data); };
        _mediaRecorder.onstop = () => {
            stream.getTracks().forEach(t => t.stop());
            const finalMime = _mediaRecorder.mimeType || 'audio/webm';
            _audioBlob = new Blob(_audioChunks, { type: finalMime.split(';')[0] });
            _showAudioPreview(_audioBlob);
        };
        _mediaRecorder.start();
        _recordingSeconds = 0;
        _showRecordingBar();
        _recordingTimer = setInterval(() => {
            _recordingSeconds++;
            const t = document.getElementById('audio-rec-timer');
            if (t) t.textContent = _fmtTime(_recordingSeconds);
            if (_recordingSeconds >= 120) _stopAudioRecording(); // max 2 min
        }, 1000);
    }).catch(err => {
        showToast('Microfone não disponível: ' + (err.message || err));
    });
}

function _stopAudioRecording() {
    if (_mediaRecorder && _mediaRecorder.state !== 'inactive') _mediaRecorder.stop();
    clearInterval(_recordingTimer);
    _recordingTimer = null;
    _hideRecordingBar();
}

function _fmtTime(s) {
    const m = Math.floor(s / 60);
    return m + ':' + String(s % 60).padStart(2, '0');
}

function _showRecordingBar() {
    _removeAudioBars();
    const btnMic = document.getElementById('btn-mic-record');
    if (btnMic) btnMic.classList.add('recording');
    const composer = document.getElementById('chat-composer');
    if (!composer) return;
    const bar = document.createElement('div');
    bar.id = 'audio-rec-bar';
    bar.className = 'audio-rec-bar';
    bar.innerHTML = `
        <span class="audio-rec-dot"></span>
        <span class="audio-rec-timer" id="audio-rec-timer">0:00</span>
        <span style="font-size:12px;color:var(--text-secondary);flex:1">Gravando...</span>
        <button class="audio-rec-stop" onclick="toggleAudioRecording()">
            <i class="fa-solid fa-stop"></i> Parar
        </button>`;
    composer.parentNode.insertBefore(bar, composer);
    // disable other composer inputs while recording
    ['btn-attach-media','btn-send-message','chat-input'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.disabled = true;
    });
}

function _hideRecordingBar() {
    const btnMic = document.getElementById('btn-mic-record');
    if (btnMic) btnMic.classList.remove('recording');
    const bar = document.getElementById('audio-rec-bar');
    if (bar) bar.remove();
}

function _showAudioPreview(blob) {
    _removeAudioBars();
    const url = URL.createObjectURL(blob);
    const composer = document.getElementById('chat-composer');
    if (!composer) return;
    const bar = document.createElement('div');
    bar.id = 'audio-preview-bar';
    bar.className = 'audio-preview-bar';
    bar.innerHTML = `
        <audio controls src="${url}" class="audio-preview-bar audio" style="flex:1;height:36px;min-width:0"></audio>
        <button class="audio-preview-cancel" id="audio-preview-cancel">Cancelar</button>
        <button class="audio-preview-send" id="audio-preview-send"><i class="fa-solid fa-paper-plane"></i> Enviar</button>`;
    composer.parentNode.insertBefore(bar, composer);
    bar.querySelector('#audio-preview-cancel').addEventListener('click', () => {
        URL.revokeObjectURL(url);
        _removeAudioBars();
        _reenableComposer();
    });
    bar.querySelector('#audio-preview-send').addEventListener('click', async () => {
        URL.revokeObjectURL(url);
        _removeAudioBars();
        await _sendAudioBlob(blob);
        _reenableComposer();
    });
}

function _removeAudioBars() {
    document.getElementById('audio-rec-bar')?.remove();
    document.getElementById('audio-preview-bar')?.remove();
}

function _reenableComposer() {
    if (!is24hClosed(activeContact)) {
        ['btn-attach-media','btn-send-message','chat-input','btn-mic-record'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.disabled = false;
        });
    }
}

async function _sendAudioBlob(blob) {
    if (!_sb || !activeContactId) return;
    const btnMic = document.getElementById('btn-mic-record');
    if (btnMic) { btnMic.disabled = true; }
    try {
        const baseMime = blob.type.split(';')[0];
        const ext = _audioExt(baseMime);
        const path = `crm/audio-${Date.now()}-${(activeContactId || '').slice(-8)}.${ext}`;
        const { error: upErr } = await _sb.storage.from('whatsapp-media').upload(path, blob, { contentType: baseMime, upsert: false });
        if (upErr) throw new Error('Upload falhou: ' + upErr.message);
        const { data: { publicUrl } } = _sb.storage.from('whatsapp-media').getPublicUrl(path);
        const res = await fetch(`${BACKEND_URL}/api/admin/contacts/${encodeURIComponent(activeContactId)}/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
            body: JSON.stringify({ mediaUrl: publicUrl, mediaType: 'audio' })
        });
        if (!res.ok) {
            const j = await res.json().catch(() => ({}));
            throw new Error(j.error || 'Falha ao enviar áudio');
        }
        if (activeContact) activeContact.bot_paused = true;
        const c = allContacts.find(x => x.wa_id === activeContactId);
        if (c) c.bot_paused = true;
        updateBotButtonUI(true);
        if (activeContact) await refreshActiveChat(activeContact);
        refreshContactsList();
    } catch (err) {
        showToast(err.message || 'Falha ao enviar áudio.');
    } finally {
        if (btnMic) { btnMic.disabled = false; }
        _audioBlob = null;
    }
}

// Envia uma mensagem como ATENDENTE HUMANO (assume o contato). O backend já
// pausa o bot; aqui refletimos isso na UI e anexamos a mensagem enviada.
async function handleMediaAttachment() {
    const fileInput = document.getElementById('media-file-input');
    const file = fileInput?.files?.[0];
    if (!file || !activeContactId) return;
    if (is24hClosed(activeContact)) { showToast('Janela de 24h encerrada — aguarde o cliente escrever.'); if (fileInput) fileInput.value = ''; return; }
    if (!_sb) { showToast('Supabase não conectado — não é possível enviar arquivos.'); return; }

    const mime = file.type;
    let mediaType = 'document';
    if (mime.startsWith('image/')) mediaType = 'image';
    else if (mime.startsWith('video/')) mediaType = 'video';
    else if (mime.startsWith('audio/')) mediaType = 'audio';

    const btnAttach = document.getElementById('btn-attach-media');
    const btnSend = document.getElementById('btn-send-message');
    if (btnAttach) { btnAttach.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>'; btnAttach.disabled = true; }
    if (btnSend) btnSend.disabled = true;

    try {
        const ext = file.name.split('.').pop() || 'bin';
        const path = `crm/${Date.now()}-${(activeContactId || '').slice(-8)}.${ext}`;
        const { error: upErr } = await _sb.storage.from('whatsapp-media').upload(path, file, { contentType: mime, upsert: false });
        if (upErr) throw new Error('Upload falhou: ' + upErr.message);

        const { data: { publicUrl } } = _sb.storage.from('whatsapp-media').getPublicUrl(path);

        const caption = document.getElementById('chat-input')?.value?.trim() || '';
        const res = await fetch(`${BACKEND_URL}/api/admin/contacts/${encodeURIComponent(activeContactId)}/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
            body: JSON.stringify({
                mediaUrl: publicUrl,
                mediaType,
                caption: caption || undefined,
                filename: mediaType === 'document' ? file.name : undefined,
            })
        });
        if (!res.ok) {
            const j = await res.json().catch(() => ({}));
            throw new Error(j.error || 'Falha ao enviar');
        }
        const inputEl = document.getElementById('chat-input');
        if (inputEl) { inputEl.value = ''; autoGrow(inputEl); }
        if (activeContact) activeContact.bot_paused = true;
        const c = allContacts.find(x => x.wa_id === activeContactId);
        if (c) c.bot_paused = true;
        updateBotButtonUI(true);
        if (activeContact) await refreshActiveChat(activeContact);
        refreshContactsList();
    } catch (err) {
        showToast(err.message || 'Falha ao enviar arquivo.');
    } finally {
        if (btnAttach) { btnAttach.innerHTML = '<i class="fa-solid fa-paperclip"></i>'; btnAttach.disabled = false; }
        if (btnSend) btnSend.disabled = false;
        if (fileInput) fileInput.value = '';
    }
}

async function sendHumanMessage() {
    const input = document.getElementById('chat-input');
    const btn = document.getElementById('btn-send-message');
    if (!input || !activeContactId) return;
    if (is24hClosed(activeContact)) { showToast('Janela de 24h encerrada — aguarde o cliente escrever.'); return; }
    const text = input.value.trim();
    if (!text) return;

    input.disabled = true;
    if (btn) btn.disabled = true;
    try {
        const res = await fetch(`${BACKEND_URL}/api/admin/contacts/${encodeURIComponent(activeContactId)}/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
            body: JSON.stringify({ text })
        });
        if (!res.ok) {
            let msg = 'Não foi possível enviar a mensagem.';
            try { const j = await res.json(); if (j && j.error) msg = j.error; } catch (e) { /* ignore */ }
            throw new Error(msg);
        }
        input.value = '';
        autoGrow(input);
        // Backend pausou o bot → reflete na UI imediatamente.
        if (activeContact) activeContact.bot_paused = true;
        const c = allContacts.find(x => x.wa_id === activeContactId);
        if (c) c.bot_paused = true;
        updateBotButtonUI(true);
        if (activeContact) await refreshActiveChat(activeContact);
        refreshContactsList();
    } catch (err) {
        showToast(err.message || 'Falha ao enviar.');
    } finally {
        input.disabled = false;
        if (btn) btn.disabled = false;
        input.focus();
    }
}

// Funções de sincronização periódica (tempo real silencioso) para o Painel Admin
async function refreshContactsList() {
    let fetchedContacts = [];

    // Tenta primeiro obter os contatos da API do backend
    if (adminToken && BACKEND_URL !== undefined) {
        try {
            const res = await fetch(`${BACKEND_URL}/api/admin/contacts`, {
                headers: { 'Authorization': `Bearer ${adminToken}` }
            });
            if (res.ok) {
                const { contacts } = await res.json();
                fetchedContacts = contacts || [];
            }
        } catch (e) {
            // Falha silenciosa em background
        }
    }

    // Fallback: Supabase
    if (fetchedContacts.length === 0 && _sb) {
        try {
            fetchedContacts = await pagedSelect('contacts', '*');
        } catch (err) {
            // Falha silenciosa em background
        }
    }

    if (fetchedContacts.length > 0) {
        allContacts = fetchedContacts;

        // Mantém o contato ativo e o botão do bot em sincronia com o servidor.
        const active = allContacts.find(c => c.wa_id === activeContactId);
        if (active) {
            activeContact = active;
            updateBotButtonUI(active.bot_paused);
            apply24hWarning(active);
        }

        // Renderiza (incremental, sem flicker) respeitando busca + filtro de assunto.
        renderContactsFiltered();
    }
}

// Atualiza a conversa aberta SEM reconstruir tudo: só anexa as mensagens novas
// (por id) e preserva a rolagem do usuário (só desce se já estava no fim).
async function refreshActiveChat(contact) {
    const messagesBox = document.getElementById('chat-messages-box');
    if (!messagesBox || !contact) return;

    const messages = await fetchMessages(contact.wa_id);
    const visible = messages.filter(m => m.role !== 'tool' && m.role !== 'system');

    // Primeira pintura (ou conversa estava vazia) → render completo.
    if (messagesBox.querySelector('.chat-placeholder, .loading-spinner') || renderedMsgIds.size === 0) {
        if (visible.length === 0) return;
        renderMessagesFull(messagesBox, messages);
        return;
    }

    const nearBottom = messagesBox.scrollHeight - messagesBox.scrollTop - messagesBox.clientHeight < 120;
    let added = false;
    visible.forEach(m => {
        const key = m.id != null ? String(m.id) : null;
        if (key && renderedMsgIds.has(key)) return;
        appendBubble(messagesBox, m);
        if (key) renderedMsgIds.add(key);
        added = true;
    });
    if (added && nearBottom) messagesBox.scrollTop = messagesBox.scrollHeight;
}

const _MS_24H = 24 * 60 * 60 * 1000;
function is24hClosed(contact) {
    const ts = contact?.last_seen_at ?? contact?.last_message_at;
    return ts ? (Date.now() - Number(ts)) > _MS_24H : false;
}

function apply24hWarning(contact) {
    const prev = document.getElementById('window-24h-banner');
    if (prev) prev.remove();
    if (!contact || !is24hClosed(contact)) return;
    const input    = document.getElementById('chat-input');
    const btnSend  = document.getElementById('btn-send-message');
    const btnAttach = document.getElementById('btn-attach-media');
    const btnMicEl  = document.getElementById('btn-mic-record');
    if (input)    input.disabled    = true;
    if (btnSend)  btnSend.disabled  = true;
    if (btnAttach) btnAttach.disabled = true;
    if (btnMicEl)  btnMicEl.disabled  = true;
    const composer = document.getElementById('chat-composer');
    if (!composer) return;
    const banner = document.createElement('div');
    banner.id = 'window-24h-banner';
    banner.className = 'window-24h-banner';
    banner.innerHTML = '<i class="fa-solid fa-clock-rotate-left"></i> Janela de 24h encerrada — aguarde o cliente escrever para responder';
    composer.parentNode.insertBefore(banner, composer);
}

function updateBotButtonUI(botPaused) {
    const btn = document.getElementById('btn-toggle-bot');
    if (!btn) return;
    if (botPaused) {
        btn.className = 'btn btn-resume';
        btn.querySelector('i').className = 'fa-solid fa-play';
        btn.querySelector('span').textContent = 'Retomar Bot';
    } else {
        btn.className = 'btn btn-pause';
        btn.querySelector('i').className = 'fa-solid fa-pause';
        btn.querySelector('span').textContent = 'Pausar Bot';
    }
}

async function toggleBotStatus() {
    if (!activeContactId) return;

    const contact = allContacts.find(c => c.wa_id === activeContactId);
    if (!contact) return;

    const nextState = !contact.bot_paused;
    try {
        // Caminho principal: backend (não depende do _sb do navegador).
        const res = await fetch(`${BACKEND_URL}/api/admin/contacts/${encodeURIComponent(activeContactId)}/pause`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
            body: JSON.stringify({ paused: nextState })
        });
        if (!res.ok) {
            // Fallback: escreve direto no Supabase, se conectado.
            if (!_sb) throw new Error('Backend indisponível e Supabase não conectado.');
            const { error } = await _sb.from('contacts').update({ bot_paused: nextState }).eq('wa_id', activeContactId);
            if (error) throw error;
        }
        contact.bot_paused = nextState;
        if (activeContact) activeContact.bot_paused = nextState;
        updateBotButtonUI(nextState);
        renderContactsList(allContacts);
    } catch (err) {
        console.error('Erro ao alterar status do bot:', err);
        showToast(`Não foi possível alterar o status do bot. ${err.message || ''}`);
    }
}

// 6b. APRENDIZADO DO BOT — lê intent_learning (read-only, aditivo)
async function loadIntentLearning() {
    const wrapper = document.getElementById('banco-learning');
    if (!wrapper || !_sb) return;

    try {
        const { data, error } = await _sb
            .from('intent_learning')
            .select('canonical_key, intent_kind, cache_hits, positive_outcomes, negative_outcomes, status')
            .order('cache_hits', { ascending: false })
            .limit(50);

        if (error || !data || data.length === 0) {
            wrapper.style.display = 'none';
            return;
        }

        wrapper.style.display = 'block';

        const active    = data.filter(r => r.status === 'active').length;
        const candidate = data.filter(r => r.status === 'candidate').length;
        const totalHits = data.reduce((s, r) => s + (r.cache_hits || 0), 0);

        document.getElementById('learn-active-count').textContent    = active;
        document.getElementById('learn-candidate-count').textContent = candidate;
        document.getElementById('learn-cache-hits').textContent      = totalHits;

        const tbody = document.getElementById('learning-table-body');
        tbody.innerHTML = '';
        data.forEach(r => {
            const total   = (r.positive_outcomes || 0) + (r.negative_outcomes || 0);
            const pct     = total > 0 ? Math.round((r.positive_outcomes / total) * 100) : null;
            const pctText = pct !== null ? `${pct}%` : '—';
            const barFill = pct !== null ? `style="width:${pct}%"` : '';
            const isActive = r.status === 'active';
            const badge = isActive
                ? '<span class="intent-badge active"><i class="fa-solid fa-circle-check"></i> ativa</span>'
                : '<span class="intent-badge candidate"><i class="fa-solid fa-clock"></i> candidata</span>';

            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td><code style="font-size:12px">${escapeHtml(r.canonical_key || '')}</code></td>
                <td>${escapeHtml(r.intent_kind || '—')}</td>
                <td>${r.cache_hits || 0}</td>
                <td>
                    <div class="success-bar-wrap">
                        <div class="success-bar"><div class="success-bar-fill" ${barFill}></div></div>
                        <span class="success-pct">${pctText}</span>
                    </div>
                </td>
                <td>${badge}</td>`;
            tbody.appendChild(tr);
        });
    } catch (e) {
        console.warn('intent_learning indisponível (migração pode não ter rodado):', e);
        const wrapper2 = document.getElementById('banco-learning');
        if (wrapper2) wrapper2.style.display = 'none';
    }
}

// 7. BANCO DE DADOS — apenas dados reais
let currentTableData = [];

// Carrega lista de unidades do Supabase (cache em memória).
async function loadUnitsCache(force = false) {
    if (!_sb) return cachedUnits;
    if (cachedUnits.length > 0 && !force) return cachedUnits;
    try {
        const { data, error } = await _sb.from('school_units').select('id, name').order('name');
        if (error) throw error;
        cachedUnits = data || [];
    } catch (e) {
        console.warn('Não foi possível carregar unidades:', e);
    }
    return cachedUnits;
}

// Renderiza os chips do filtro de unidade no topo da aba Produtos.
// Sempre tem 1 unidade selecionada — não existe "todas".
async function renderUnitFilterChips() {
    await loadUnitsCache();
    const container = document.getElementById('unit-filter-chips');
    if (!container) return;
    container.innerHTML = '';

    // Pré-seleciona a primeira unidade se nenhuma estiver ativa ainda.
    if (!selectedUnitFilter && cachedUnits.length > 0) {
        selectedUnitFilter = cachedUnits[0].id;
    }
    // Atendente de unidade não muda o filtro: fica preso na unidade dela.
    if (window.LOCKED_UNIT) selectedUnitFilter = window.LOCKED_UNIT;

    cachedUnits.forEach(u => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'unit-chip' + (selectedUnitFilter === u.id ? ' active' : '');
        btn.textContent = u.name;
        btn.addEventListener('click', () => {
            if (window.LOCKED_UNIT) return; // atendente de unidade não alterna unidade
            selectedUnitFilter = u.id;
            renderUnitFilterChips();
            loadDatabaseTable();
        });
        container.appendChild(btn);
    });
}

async function loadDatabaseTable() {
    const tableBody = document.getElementById('db-data-body');
    const tableHead = document.querySelector('#db-data-table thead');
    if (!tableBody || !tableHead) return;

    // Mostra/esconde barra de filtro de unidade (só para school_products)
    const filterBar = document.getElementById('unit-filter-bar');
    if (filterBar) {
        if (activeTable === 'school_products') {
            filterBar.style.display = 'flex';
            await renderUnitFilterChips();
        } else {
            filterBar.style.display = 'none';
        }
    }

    const columns = TABLE_SCHEMAS[activeTable];
    let headHtml = '<tr>';
    columns.forEach(col => { headHtml += `<th>${col.label}</th>`; });
    headHtml += '<th class="action-column">Ações</th></tr>';
    tableHead.innerHTML = headHtml;

    if (!_sb) {
        tableBody.innerHTML = `<tr><td colspan="${columns.length + 1}"><div class="offline-banner"><i class="fa-solid fa-plug-circle-xmark"></i><h3>Sem conexão ao Supabase</h3><p>Vá em <strong>Configurações</strong> e insira suas credenciais.</p></div></td></tr>`;
        return;
    }

    tableBody.innerHTML = `<tr><td colspan="${columns.length + 1}" class="loading-spinner">Carregando...</td></tr>`;

    try {
        let query = _sb.from(activeTable).select('*');
        // Filtro de unidade quando aplicável
        if (activeTable === 'school_products' && selectedUnitFilter) {
            query = query.eq('unit_id', selectedUnitFilter);
        }
        const { data, error } = await query;
        if (error) throw error;

        currentTableData = data || [];
        if (currentTableData.length === 0) {
            tableBody.innerHTML = `<tr><td colspan="${columns.length + 1}" class="no-records">Nenhum registro encontrado${selectedUnitFilter ? ' para esta unidade' : ''}.</td></tr>`;
            return;
        }

        // Map id → nome de unidade para resolver unit_id na renderização
        const unitNameById = {};
        cachedUnits.forEach(u => { unitNameById[u.id] = u.name; });

        tableBody.innerHTML = '';
        currentTableData.forEach(row => {
            const tr = document.createElement('tr');
            let html = '';
            columns.forEach(col => {
                let val = row[col.name];
                if (val === null || val === undefined) val = '<span class="null-val">-</span>';
                else if (col.name === 'unit_id') val = unitNameById[val] || `<code>${val}</code>`;
                else if (col.type === 'number') val = /fee|preco|valor|annual/i.test(col.name) ? `R$ ${parseFloat(val).toFixed(2)}` : String(val);
                else if (col.name === 'image_url' && val && val.startsWith('http')) val = `<a href="${val}" target="_blank" class="db-img-preview-link"><i class="fa-solid fa-image"></i> Ver Foto</a>`;
                else if (typeof val === 'string' && val.length > 60) val = val.substring(0, 60) + '...';
                html += `<td>${val}</td>`;
            });
            html += `<td class="action-column">
                <button class="btn btn-action-edit" onclick="openEditModal('${row.id}')" title="Editar"><i class="fa-solid fa-pen-to-square"></i></button>
                <button class="btn btn-action-delete" onclick="deleteRow('${row.id}')" title="Excluir"><i class="fa-solid fa-trash"></i></button>
            </td>`;
            tr.innerHTML = html;
            tableBody.appendChild(tr);
        });
    } catch (err) {
        console.error('Erro ao ler tabela:', err);
        const msg = err.message || String(err);
        const isTableMissing  = /relation .* does not exist|table .* does not exist/i.test(msg);
        const isColumnMissing = /column .* does not exist|could not find the .* column/i.test(msg);
        let friendlyMsg;
        if (isTableMissing) {
            friendlyMsg = `<div class="offline-banner"><i class="fa-solid fa-table-cells-large"></i><h3>Tabela não existe no Supabase</h3><p>A tabela <strong>${activeTable}</strong> não existe.<br>Execute o script <strong>admin-panel/supabase-reset.sql</strong> no SQL Editor do Supabase.</p></div>`;
        } else if (isColumnMissing) {
            friendlyMsg = `<div class="offline-banner"><i class="fa-solid fa-table-cells-large"></i><h3>Coluna faltando no Supabase</h3><p>A tabela <strong>${activeTable}</strong> existe mas está sem uma coluna que o painel precisa.<br><br><strong>Erro:</strong> <code>${msg}</code><br><br>Cole o trecho abaixo no SQL Editor do Supabase:<br><pre style="background:#000;color:#0f0;padding:10px;border-radius:6px;text-align:left;font-size:12px;overflow:auto;">ALTER TABLE school_products ADD COLUMN IF NOT EXISTS unit_id TEXT;\nCREATE INDEX IF NOT EXISTS idx_school_products_unit ON school_products (unit_id);</pre></p></div>`;
        } else {
            friendlyMsg = `<div class="offline-banner"><i class="fa-solid fa-circle-exclamation"></i><h3>Erro ao carregar dados</h3><p>${msg}</p></div>`;
        }
        tableBody.innerHTML = `<tr><td colspan="${columns.length + 1}">${friendlyMsg}</td></tr>`;
    }
}

async function openAddModal() {
    if (!_sb) { alert('Conecte ao Supabase nas Configurações para adicionar registros.'); return; }
    editRecordId = null;
    document.getElementById('modal-title').textContent = 'Adicionar Novo Registro';
    await buildModalFields();
    document.getElementById('db-modal').style.display = 'flex';
}

window.openEditModal = async function(id) {
    editRecordId = id;
    document.getElementById('modal-title').textContent = 'Editar Registro';
    await buildModalFields();
    const row = currentTableData.find(r => r.id.toString() === id.toString());
    if (row) {
        TABLE_SCHEMAS[activeTable].forEach(col => {
            const input = document.getElementById(`form-field-${col.name}`);
            if (input && col.type !== 'file') input.value = row[col.name] !== null ? row[col.name] : '';
            if (col.type === 'file' && row[col.name]) {
                const helper = document.getElementById(`helper-${col.name}`);
                if (helper) helper.innerHTML = `<span class="img-curr-helper">Imagem atual: <a href="${row[col.name]}" target="_blank">Ver</a></span>`;
            }
        });
    }
    document.getElementById('db-modal').style.display = 'flex';
};

function closeModal() {
    document.getElementById('db-modal').style.display = 'none';
    document.getElementById('db-modal-form').reset();
}

async function buildModalFields() {
    const container = document.getElementById('modal-fields-container');
    if (!container) return;
    container.innerHTML = '';

    // Garante que unidades estão carregadas antes de montar selects dinâmicos
    if (TABLE_SCHEMAS[activeTable].some(c => c.dynamicOptions === 'school_units')) {
        await loadUnitsCache();
    }

    TABLE_SCHEMAS[activeTable].forEach(col => {
        if (editRecordId === null && col.hiddenOnAdd) return;
        const group = document.createElement('div');
        group.className = 'form-group';
        const label = document.createElement('label');
        label.setAttribute('for', `form-field-${col.name}`);
        label.textContent = col.label;
        group.appendChild(label);

        let input;
        if (col.type === 'textarea') { input = document.createElement('textarea'); input.rows = 3; }
        else if (col.type === 'select') {
            input = document.createElement('select');
            // Opções dinâmicas (ex: lista de unidades)
            if (col.dynamicOptions === 'school_units') {
                const placeholder = document.createElement('option');
                placeholder.value = '';
                placeholder.textContent = '— Selecione a unidade —';
                input.appendChild(placeholder);
                cachedUnits.forEach(u => {
                    const o = document.createElement('option');
                    o.value = u.id;
                    o.textContent = u.name;
                    input.appendChild(o);
                });
                // Pré-seleciona se há filtro ativo
                if (editRecordId === null && selectedUnitFilter) {
                    input.value = selectedUnitFilter;
                }
            } else {
                (col.options || []).forEach(opt => { const o = document.createElement('option'); o.value = opt; o.textContent = opt; input.appendChild(o); });
            }
        } else { input = document.createElement('input'); input.type = col.type; }

        input.id = `form-field-${col.name}`;
        input.name = col.name;
        if (col.required && col.type !== 'file') input.required = true;
        if (editRecordId !== null && col.readonlyOnEdit) { input.readOnly = true; input.classList.add('readonly-field'); }

        if (col.type === 'file') {
            const wrapper = document.createElement('div');
            wrapper.className = 'file-input-wrapper';
            wrapper.appendChild(input);
            const helper = document.createElement('div');
            helper.id = `helper-${col.name}`;
            helper.className = 'file-helper-text';
            helper.textContent = 'Selecione uma foto para salvar no Storage do Supabase';
            wrapper.appendChild(helper);
            group.appendChild(wrapper);
        } else { group.appendChild(input); }
        container.appendChild(group);
    });
}

async function handleModalSubmit(e) {
    e.preventDefault();
    if (!_sb) { alert('Conecte ao Supabase nas Configurações.'); return; }

    const saveBtn = document.getElementById('btn-save-modal');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Salvando...';

    try {
        const formData = new FormData(e.target);
        const record = {};
        let fileToUpload = null, fileFieldName = null;

        TABLE_SCHEMAS[activeTable].forEach(col => {
            if (col.type === 'file') {
                const fi = document.getElementById(`form-field-${col.name}`);
                if (fi && fi.files && fi.files[0]) { fileToUpload = fi.files[0]; fileFieldName = col.name; }
            } else {
                const val = formData.get(col.name);
                if (val !== null) record[col.name] = col.type === 'number' ? parseFloat(val) : val;
            }
        });

        if (fileToUpload) {
            const fileName = `${Date.now()}_${fileToUpload.name.replace(/\s+/g, '_')}`;
            const { error: uploadErr } = await _sb.storage.from('school-media').upload(fileName, fileToUpload, { cacheControl: '3600', upsert: true });
            if (uploadErr) throw new Error(uploadErr.message.includes('not found') ? "Bucket 'school-media' não existe no Supabase Storage." : uploadErr.message);
            const { data: urlData } = _sb.storage.from('school-media').getPublicUrl(fileName);
            record[fileFieldName] = urlData.publicUrl;
        }

        if (editRecordId !== null) {
            const { error } = await _sb.from(activeTable).update(record).eq('id', editRecordId);
            if (error) throw error;
        } else {
            const { error } = await _sb.from(activeTable).insert([record]);
            if (error) throw error;
        }

        closeModal();
        await loadDatabaseTable();
    } catch (err) {
        console.error('Erro ao salvar:', err);
        alert(`Erro ao salvar: ${err.message || err}`);
    } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Salvar Registro';
    }
}

window.deleteRow = async function(id) {
    if (!_sb) { alert('Conecte ao Supabase nas Configurações.'); return; }
    if (!confirm('Excluir este registro permanentemente?')) return;
    try {
        const { error } = await _sb.from(activeTable).delete().eq('id', id);
        if (error) throw error;
        await loadDatabaseTable();
    } catch (err) {
        console.error('Erro ao deletar:', err);
        alert('Não foi possível excluir. Pode estar sendo referenciado por outras tabelas.');
    }
};

// 8. IMPORTAÇÃO CSV
let parsedCSVRows = [];

const CSV_EXAMPLES = {
    // school_products é gerado dinamicamente em downloadCSVExample() para
    // injetar os unit_id reais das unidades cadastradas no Supabase.
    school_products: null,
    school_levels: [
        ['id', 'nivel', 'descricao', 'preco_mensal', 'preco_semestral', 'preco_anual', 'incluso'],
        ['ef1', 'Ensino Fundamental 1', '1° ao 5° ano', '1200', '7200', '14400', '"Material didático,Acompanhamento pedagógico individual,Plataforma digital"'],
        ['ef2', 'Ensino Fundamental 2', '6° ao 9° ano', '1400', '8400', '16800', '"Material didático,Acompanhamento pedagógico individual,Plataforma digital"'],
        ['em', 'Ensino Médio', '1° e 2° série', '1700', '10200', '20400', '"Material didático,Simulados mensais,Plataforma digital"'],
        ['pre-enem', 'Pré-Enem (Eixo)', 'Terceirão e Cursinho', '1900', '11400', '22800', '"Material didático especializado para Enem,Acompanhamento pedagógico,Redação semanal"']
    ],
    school_contacts: [
        ['name', 'role_title', 'phone_number'],
        ['Atendimento Batista Campos', 'Telefone fixo Batista Campos', '559133235000'],
        ['Atendimento Augusto Montenegro', 'Telefone fixo unidade Augusto Montenegro', '559131203188'],
        ['Atendimento Cidade Nova', 'Telefone fixo unidade Cidade Nova (Ananindeua)', '559133460011']
    ],
    school_materials: [
        ['nivel', 'subject', 'title', 'download_url', 'image_url'],
        ['Ensino Fundamental', 'Matemática', 'Apostila de Álgebra — 1° Bimestre', 'https://exemplo.com/matematica-algebra.pdf', ''],
        ['Ensino Fundamental', 'Português', 'Gramática e Redação — Vol. 1', 'https://exemplo.com/portugues-vol1.pdf', ''],
        ['Ensino Médio', 'Física', 'Mecânica Clássica — 2° Ano', 'https://exemplo.com/fisica-mecanica.pdf', ''],
        ['Ensino Médio', 'Química', 'Química Orgânica — Apostila Completa', 'https://exemplo.com/quimica-organica.pdf', '']
    ],
    school_units: [
        ['id', 'name', 'address', 'phone', 'whatsapp', 'hours', 'levels', 'infrastructure', 'activities', 'capacity'],
        ['sede', 'Batista Campos', 'Batista Campos, Belém — PA', '(91) 3323-5000', '', 'Seg-Sex: entrada 07:30 com 30 min de tolerância', 'Maternal, Jardim I e II, Fundamental 1, Fundamental 2, Ensino Médio, Pré-Enem (Eixo)', '"Quadra coberta,ginásio,campo,piscina,laboratórios,biblioteca,auditório,refeitório,parquinho,brinquedoteca,sala de robótica/maker,sala de música/artes"', '"Cursos específicos,Escolinhas de esporte,NAE (Núcleo de Artes e Empreendedorismo) a partir de 2027"', 'A confirmar'],
        ['augusto-montenegro', 'Augusto Montenegro', 'Rod. Augusto Montenegro, 130 — Parque Verde, Belém', '(91) 3120-3188', '', 'Seg-Sex: entrada 07:30 com 30 min de tolerância', 'Maternal, Jardim I e II, Fundamental 1, Fundamental 2, Ensino Médio, Pré-Enem (Eixo)', '"Quadra coberta,ginásio,campo,piscina,laboratórios,biblioteca,auditório,refeitório,parquinho,brinquedoteca,sala de robótica/maker,sala de música/artes"', '"Cursos específicos,Escolinhas de esporte,NAE a partir de 2027"', 'A confirmar'],
        ['cidade-nova', 'Cidade Nova (Ananindeua)', 'Conj. Cidade Nova II, Av. SN-3 esq. WE-21, 3277 — Ananindeua', '(91) 3346-0011', '', 'Seg-Sex: entrada 07:30 com 30 min de tolerância', 'Maternal, Jardim I e II, Fundamental 1, Fundamental 2, Ensino Médio, Pré-Enem (Eixo)', '"Quadra coberta,ginásio,campo,piscina,laboratórios,biblioteca,auditório,refeitório,parquinho,brinquedoteca,sala de robótica/maker,sala de música/artes"', '"Cursos específicos,Escolinhas de esporte,NAE a partir de 2027"', 'A confirmar']
    ]
};

async function downloadCSVExample() {
    let rows = CSV_EXAMPLES[activeTable];

    // school_products: gera dinamicamente usando as unidades reais do Supabase
    // (assim os unit_id no exemplo são os mesmos IDs que você tem cadastrados).
    if (activeTable === 'school_products') {
        await loadUnitsCache();
        if (cachedUnits.length === 0) {
            alert('Cadastre primeiro as Unidades antes de importar Produtos.');
            return;
        }
        const header = ['unit_id', 'category', 'name', 'description', 'monthly_fee', 'material_fee', 'schedule', 'image_url'];
        const sampleProducts = [
            { category: 'Educação Infantil',                  name: 'Maternal',            description: 'Crianças de 2 a 3 anos. Estimulação sensorial.', monthly_fee: '1200', material_fee: '300', schedule: 'Seg-Sex: 07h30-11h30' },
            { category: 'Educação Infantil',                  name: 'Jardim I',            description: 'Crianças de 3 a 4 anos.',                          monthly_fee: '1250', material_fee: '320', schedule: 'Seg-Sex: 07h30-11h30' },
            { category: 'Ensino Fundamental — Anos Iniciais', name: '1º Ano',              description: 'Alfabetização e letramento.',                       monthly_fee: '1300', material_fee: '380', schedule: 'Seg-Sex: 07h-12h' },
            { category: 'Ensino Médio',                       name: '1ª Série EM',         description: 'Sistema Poliedro. Simulados mensais.',              monthly_fee: '1700', material_fee: '500', schedule: 'Seg-Sex: 07h-12h30' },
            { category: 'Pré-Vestibular (Eixo)',              name: 'Eixo Pré-Vestibular', description: 'Preparatório intensivo ENEM/vestibular.',           monthly_fee: '1900', material_fee: '550', schedule: 'Seg-Sex: 07h-17h' },
            { category: 'Escolinhas de Esporte',              name: 'Futsal',              description: 'Iniciação esportiva.',                              monthly_fee: '350',  material_fee: '0',   schedule: 'Ter/Qui: 14h-15h30' },
            { category: 'Cursos Específicos',                 name: 'Inglês',              description: 'Do básico ao avançado.',                            monthly_fee: '280',  material_fee: '120', schedule: 'Seg/Qua: 12h-13h' }
        ];
        rows = [header];
        // Pega APENAS a unidade selecionada (o filtro ativo) — exemplo focado.
        // Se quiser todas, escolha "Sede" no filtro depois de cadastrar e
        // duplicar pelo painel.
        const unitForExample = cachedUnits.find(u => u.id === selectedUnitFilter) || cachedUnits[0];
        sampleProducts.forEach(p => {
            rows.push([unitForExample.id, p.category, p.name, p.description, p.monthly_fee, p.material_fee, p.schedule, '']);
        });
    }

    if (!rows) return;

    // Escapa campos com vírgula/aspas/quebras envolvendo em "..."
    const escapeCell = (cell) => {
        const s = String(cell ?? '');
        if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
        return s;
    };
    const csv = rows.map(row => row.map(escapeCell).join(',')).join('\r\n');
    const tableLabel = { school_products: 'produtos', school_levels: 'mensalidades', school_contacts: 'contatos', school_materials: 'materiais', school_units: 'unidades' }[activeTable] || activeTable;

    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `modelo_${tableLabel}.csv`;
    a.click();
    URL.revokeObjectURL(url);
}

function openCSVModal() {
    if (!_sb) { alert('Conecte ao Supabase nas Configurações para importar dados.'); return; }
    parsedCSVRows = [];
    const tableLabel = { school_products: 'Produtos & Turmas', school_levels: 'Mensalidades (Níveis)', school_contacts: 'Contatos do Colégio', school_materials: 'Materiais Escolares', school_units: 'Unidades / Campi' }[activeTable] || activeTable;
    document.getElementById('csv-modal-title').textContent = `Importar CSV — ${tableLabel}`;
    document.getElementById('csv-file-input').value = '';
    document.getElementById('csv-drop-label').textContent = 'Clique para selecionar ou arraste o arquivo CSV aqui';
    document.getElementById('csv-drop-zone').classList.remove('has-file', 'dragover');
    document.getElementById('csv-preview-section').style.display = 'none';
    document.getElementById('csv-errors').style.display = 'none';
    document.getElementById('btn-import-csv-confirm').disabled = true;
    document.getElementById('csv-modal').style.display = 'flex';
}

function closeCSVModal() {
    document.getElementById('csv-modal').style.display = 'none';
    parsedCSVRows = [];
}

function parseCSVText(text) {
    text = text.replace(/^﻿/, '');
    const lines = text.split(/\r?\n/).filter(l => l.trim() !== '');
    if (lines.length < 2) return { headers: [], rows: [], error: 'O CSV precisa ter ao menos uma linha de cabeçalho e uma linha de dados.' };

    const parseLine = (line) => {
        const result = [];
        let current = '', inQuotes = false;
        for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            if (ch === '"') {
                if (inQuotes && line[i + 1] === '"') { current += '"'; i++; }
                else inQuotes = !inQuotes;
            } else if (ch === ',' && !inQuotes) {
                result.push(current.trim());
                current = '';
            } else {
                current += ch;
            }
        }
        result.push(current.trim());
        return result;
    };

    const headers = parseLine(lines[0]);
    const rows = lines.slice(1).map(line => {
        const vals = parseLine(line);
        const row = {};
        headers.forEach((h, i) => { row[h] = vals[i] !== undefined ? vals[i] : ''; });
        return row;
    });

    return { headers, rows };
}

function handleCSVFile(file) {
    if (!file) return;
    document.getElementById('csv-drop-label').textContent = `Arquivo selecionado: ${file.name}`;
    document.getElementById('csv-drop-zone').classList.add('has-file');

    const reader = new FileReader();
    reader.onload = (e) => {
        const errorsEl = document.getElementById('csv-errors');
        const { headers, rows, error } = parseCSVText(e.target.result);

        if (error) {
            errorsEl.style.display = 'block';
            errorsEl.innerHTML = `<i class="fa-solid fa-circle-exclamation"></i> ${error}`;
            document.getElementById('csv-preview-section').style.display = 'none';
            document.getElementById('btn-import-csv-confirm').disabled = true;
            return;
        }

        const schema = TABLE_SCHEMAS[activeTable];
        const requiredCols = schema.filter(c => c.required && !c.hiddenOnAdd && !c.readonly).map(c => c.name);
        const missing = requiredCols.filter(h => !headers.includes(h));

        if (missing.length > 0) {
            errorsEl.style.display = 'block';
            errorsEl.innerHTML = `<i class="fa-solid fa-circle-exclamation"></i> Colunas obrigatórias ausentes no CSV: <strong>${missing.join(', ')}</strong>. Baixe o modelo para ver o formato correto.`;
            document.getElementById('csv-preview-section').style.display = 'none';
            document.getElementById('btn-import-csv-confirm').disabled = true;
            return;
        }

        errorsEl.style.display = 'none';
        parsedCSVRows = rows;

        const head = document.getElementById('csv-preview-head');
        const body = document.getElementById('csv-preview-body');
        document.getElementById('csv-row-count').textContent = `${rows.length} linha(s) encontrada(s)`;

        head.innerHTML = '<tr>' + headers.map(h => `<th>${h}</th>`).join('') + '</tr>';
        const previewRows = rows.slice(0, 5);
        body.innerHTML = previewRows.map(row =>
            '<tr>' + headers.map(h => `<td>${row[h] || '<span class="null-val">—</span>'}</td>`).join('') + '</tr>'
        ).join('');
        if (rows.length > 5) {
            body.innerHTML += `<tr><td colspan="${headers.length}" style="text-align:center;color:var(--text-muted);padding:10px">… e mais ${rows.length - 5} linha(s) não exibida(s)</td></tr>`;
        }

        document.getElementById('csv-preview-section').style.display = 'block';
        document.getElementById('btn-import-csv-confirm').disabled = false;
    };
    reader.readAsText(file, 'UTF-8');
}

async function importCSVData() {
    if (!_sb || parsedCSVRows.length === 0) return;

    const btn = document.getElementById('btn-import-csv-confirm');
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Importando...';

    const schema = TABLE_SCHEMAS[activeTable];
    const importableCols = schema.filter(col => !col.hiddenOnAdd && !col.readonly && col.type !== 'file');

    try {
        const records = parsedCSVRows.map(row => {
            const record = {};
            importableCols.forEach(col => {
                const val = row[col.name];
                if (val !== undefined && val !== '') {
                    record[col.name] = col.type === 'number' ? parseFloat(val) : val;
                }
            });
            // for school_materials, image_url can come as plain text URL from CSV
            if (activeTable === 'school_materials' && row['image_url']) {
                record['image_url'] = row['image_url'];
            }
            return record;
        });

        const { error } = await _sb.from(activeTable).insert(records);
        if (error) throw error;

        closeCSVModal();
        await loadDatabaseTable();
        showToast(`${records.length} registro(s) importado(s) com sucesso!`, 'success');
    } catch (err) {
        console.error('Erro ao importar CSV:', err);
        const errorsEl = document.getElementById('csv-errors');
        errorsEl.style.display = 'block';
        errorsEl.innerHTML = `<i class="fa-solid fa-circle-exclamation"></i> Erro ao importar: ${err.message}`;
        btn.disabled = false;
        btn.innerHTML = '<i class="fa-solid fa-file-import"></i> Importar Dados';
    }
}

function showToast(message, type = 'success') {
    const existing = document.querySelector('.toast');
    if (existing) existing.remove();

    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.innerHTML = `<i class="fa-solid ${type === 'success' ? 'fa-circle-check' : 'fa-circle-exclamation'}"></i> ${message}`;
    document.body.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('show'));
    setTimeout(() => { toast.classList.remove('show'); setTimeout(() => toast.remove(), 350); }, 3500);
}

// 9. CONFIGURAÇÕES
async function saveConfigForm(e) {
    e.preventDefault();
    const supabaseUrl = document.getElementById('input-supabase-url').value.trim();
    const supabaseAnonKey = document.getElementById('input-supabase-key').value.trim();
    
    const configPayload = {
        supabaseUrl,
        supabaseAnonKey,
        llmProvider: document.getElementById('select-llm-provider').value,
        anthropicApiKey: document.getElementById('input-anthropic-key').value.trim(),
        geminiApiKey: document.getElementById('input-gemini-key').value.trim(),
        telegramBotToken: document.getElementById('input-telegram-token').value.trim(),
        telegramChatId: document.getElementById('input-telegram-chat-id').value.trim(),
        whatsappPhoneNumberId: document.getElementById('input-whatsapp-phone-id').value.trim(),
        whatsappAccessToken: document.getElementById('input-whatsapp-token').value.trim(),
        whatsappVerifyToken: document.getElementById('input-whatsapp-verify-token').value.trim(),
        adminToken: document.getElementById('input-admin-token').value.trim(),
    };

    // Primeiro salva localmente no localStorage para conexão instantânea do painel
    if (supabaseUrl && supabaseAnonKey) {
        localStorage.setItem('SUPABASE_URL', supabaseUrl);
        localStorage.setItem('SUPABASE_ANON_KEY', supabaseAnonKey);
    }

    // Salva no .env local do servidor via chamada de API
    if (adminToken && BACKEND_URL !== undefined) {
        try {
            const res = await fetch(`${BACKEND_URL}/api/admin/config`, {
                method: 'POST',
                headers: { 
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${adminToken}`
                },
                body: JSON.stringify(configPayload)
            });
            if (res.ok) {
                if (configPayload.adminToken) {
                    adminToken = configPayload.adminToken;
                }
                alert('Configurações salvas no servidor local com sucesso! O servidor está reiniciando para aplicar as mudanças...');
            } else {
                const errData = await res.json();
                alert(`Aviso: não foi possível salvar no .env do servidor: ${errData.error || 'Erro desconhecido'}`);
            }
        } catch (err) {
            console.warn('Erro ao salvar no servidor (.env):', err);
            alert('Aviso: Salvo no cache do navegador, mas o servidor backend não respondeu para salvar no .env.');
        }
    } else {
        alert('Configurações salvas localmente no navegador!');
    }

    // Reconecta
    initConnection().then(success => {
        if (success) {
            loadDashboardStats();
            document.querySelector('.sidebar-menu li[data-tab="dashboard"]').click();
        }
    });
}

function clearConfig() {
    if (!confirm('Limpar todas as credenciais salvas neste navegador?')) return;
    localStorage.removeItem('SUPABASE_URL');
    localStorage.removeItem('SUPABASE_ANON_KEY');
    document.getElementById('input-supabase-url').value = '';
    document.getElementById('input-supabase-key').value = '';
    document.getElementById('select-llm-provider').value = 'claude';
    document.getElementById('input-anthropic-key').value = '';
    document.getElementById('input-gemini-key').value = '';
    document.getElementById('input-telegram-token').value = '';
    document.getElementById('input-telegram-chat-id').value = '';
    document.getElementById('input-whatsapp-phone-id').value = '';
    document.getElementById('input-whatsapp-token').value = '';
    document.getElementById('input-whatsapp-verify-token').value = '';
    document.getElementById('input-admin-token').value = '';
    document.getElementById('supabase-status-text').textContent = 'Desconectado';
    document.querySelector('.status-indicator').className = 'status-indicator offline';
    _sb = null;
    alert('Credenciais removidas do cache do navegador.');
}

// =============================================================
// REALTIME - substitui polling 2s, zero invocacao Vercel
// =============================================================
let realtimeFallbackPolling = null;
let realtimeChannel = null;
let adminSafetyTimer = null; // poll de segurança da conversa aberta (realtime cai calado)

function initRealtimeSubscriptions() {
    if (!_sb) {
        // Sem Supabase, ativa o polling de 30s como fallback
        activateFallbackPolling();
        return;
    }
    try {
        realtimeChannel = _sb.channel('admin-conversations')
            .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' },
                (payload) => onRealtimeMessageInsert(payload.new))
            .on('postgres_changes', { event: '*', schema: 'public', table: 'contacts' },
                (payload) => onRealtimeContactChange(payload.new, payload.eventType))
            .subscribe((status) => {
                console.log('[Realtime] status:', status);
                if (status === 'SUBSCRIBED') {
                    deactivateFallbackPolling();
                } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
                    activateFallbackPolling();
                }
            });

        // Failsafe: se em 10s nao virou SUBSCRIBED, liga fallback
        setTimeout(() => {
            if (!realtimeChannel || realtimeChannel.state !== 'joined') {
                console.warn('[Realtime] nao conectou em 10s, ativando polling fallback');
                activateFallbackPolling();
            }
        }, 10000);

        // Rede de segurança SEMPRE ativa: o Realtime às vezes fica "SUBSCRIBED"
        // mas o socket morre calado (mensagem só aparecia após F5). A cada 15s
        // re-busca a conversa aberta (refreshActiveChat é incremental/dedup).
        if (adminSafetyTimer) clearInterval(adminSafetyTimer);
        adminSafetyTimer = setInterval(() => {
            if (document.hidden || currentTab !== 'conversas') return;
            if (activeContact) refreshActiveChat(activeContact);
        }, 15000);
    } catch (e) {
        console.error('[Realtime] erro ao subscrever:', e);
        activateFallbackPolling();
    }
}

function onRealtimeMessageInsert(msg) {
    if (currentTab === 'dashboard') {
        // Bump rapido nos contadores sem refetch completo
        const totalEl = document.getElementById('stat-total-messages');
        if (totalEl) {
            const n = parseInt(totalEl.textContent, 10) || 0;
            totalEl.textContent = n + 1;
        }
        // Atualiza grafico do dia em background
        loadDashboardStats();
    }
    if (currentTab === 'conversas') {
        // Se eh da conversa ativa, append direto
        if (msg.wa_id === activeContactId) {
            const activeContact = allContacts.find(c => c.wa_id === activeContactId);
            if (activeContact) {
                refreshActiveChat(activeContact);
            }
        }
        // Atualiza lista lateral
        refreshContactsList();
    }
}

function onRealtimeContactChange(contact, eventType) {
    if (currentTab === 'conversas') {
        refreshContactsList();
    }
    if (currentTab === 'dashboard') {
        loadDashboardStats();
    }
}

function activateFallbackPolling() {
    if (realtimeFallbackPolling) return;
    console.log('[Realtime] polling fallback ATIVO (8s)');
    realtimeFallbackPolling = setInterval(async () => {
        if (currentTab === 'conversas') {
            await refreshContactsList();
            if (activeContactId) {
                const c = allContacts.find(x => x.wa_id === activeContactId);
                if (c) await refreshActiveChat(c);
            }
        } else if (currentTab === 'dashboard') {
            await loadDashboardStats();
        }
    }, 8000);
}

function deactivateFallbackPolling() {
    if (!realtimeFallbackPolling) return;
    console.log('[Realtime] polling fallback DESATIVADO (Realtime SUBSCRIBED)');
    clearInterval(realtimeFallbackPolling);
    realtimeFallbackPolling = null;
}
