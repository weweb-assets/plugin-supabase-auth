import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const source = readFileSync(new URL('../src/wwPlugin.js', import.meta.url), 'utf8');
const USER = '11111111-1111-4111-8111-111111111111';
function fixture(privateApiKey = 'sb_secret_fixture', pluginSource = source, auth = {}) {
    const clients = [],
        requests = [],
        browserCalls = [];
    const config = { privateApiKey, publicApiKey: 'sb_publishable_fixture', projectUrl: 'https://fixture.supabase.co' };
    const compiled = pluginSource.replace(/^import\s[\s\S]*?;$/gm, '').replace('export default {', 'const plugin = {');
    const { plugin, wwLib, window } = vm.runInNewContext(`${compiled}\n;({plugin, wwLib, window})`, {
        getCurrentSupabaseSettings: () => config,
        resolveRuntimeProjectUrl: value => value.projectUrl,
        createClient: (_url, key) => {
            clients.push(key);
            return {
                auth: { onAuthStateChange() {}, ...auth, admin: { listUsers: async () => ({ data: { users: [] } }) } },
            };
        },
        wwLib: {
            wwWebsiteData: { info: { id: 'qa-project' } },
            wwPlugins: {},
            wwLog: {
                error(error) {
                    throw error;
                },
            },
            wwNotification: { open() {} },
        },
        window: {},
        console: { warn() {} },
        axios: {
            get: async (...args) => {
                browserCalls.push(args);
                return { data: { paths: {} } };
            },
        },
    });
    plugin.settings = { publicData: { userRoleTable: 'user_roles' } };
    plugin.requestAPI = async request => {
        requests.push(request);
        const data = request.path.endsWith('/schema')
            ? { paths: {} }
            : request.path.endsWith('/listUsersWithRoles')
              ? [{ id: USER, roles: [{ id: 2 }] }]
              : [];
        return { data: { data } };
    };
    return { plugin, clients, requests, browserCalls, wwLib, window };
}

test('creates only the public SDK instance with new keys and loads schema via the server', async () => {
    const { plugin, clients, requests, browserCalls } = fixture();
    await plugin.load('https://fixture.supabase.co', 'sb_publishable_fixture', 'sb_secret_fixture');
    assert.deepEqual(clients, ['sb_publishable_fixture']);
    assert.equal(plugin.privateInstance, null);
    assert.equal(requests[0].path, '/legacy/supabaseAuth/schema');
    assert.equal(browserCalls.length, 0);
    assert.equal(typeof plugin._adminGetUsers, 'function');
});

test('preserves the private SDK and direct schema request for a legacy key', async () => {
    const { plugin, clients, requests, browserCalls } = fixture('legacy-jwt');
    await plugin.load('http://localhost:54321', 'sb_publishable_fixture', 'legacy-jwt');
    assert.deepEqual(clients, ['legacy-jwt', 'sb_publishable_fixture']);
    assert.equal(browserCalls.length, 1);
    assert.equal(requests.length, 0);
    await plugin._adminGetUsers();
    assert.equal(requests.length, 0);
});

const cases = [
    ['_adminGetUsers', [], 'listUsersWithRoles'],
    ['_adminGetUserRoles', [USER], 'getUserRoles'],
    ['_adminCreateUser', [{ email: 'qa@example.test', name: 'QA', attributes: [], password: 'fixture' }], 'createUser'],
    ['_adminUpdateUser', [{ id: USER }, { email: 'qa@example.test', name: 'QA', attributes: [] }], 'updateUser'],
    ['_adminUpdateUserPassword', [{ id: USER }, 'fixture'], 'updatePassword'],
    ['_adminUpdateUserRoles', [{ id: USER }, [{ id: 2 }]], 'updateUserRoles'],
    ['_adminDeleteUser', [{ id: USER }], 'deleteUser'],
    ['_adminGetRoles', [], 'listRoles'],
    ['_adminCreateRole', ['reader'], 'createRole'],
    ['_adminUpdateRole', [2, 'reader'], 'updateRole'],
    ['_adminDeleteRole', [2], 'deleteRole'],
];
for (const [method, args, operation] of cases)
    test(`routes ${method} through the allowlisted server operation`, async () => {
        const { plugin, requests } = fixture();
        plugin.switchAdmin(true);
        await plugin[method](...args);
        assert.equal(requests[0].path, `/legacy/auth/admin/${operation}`);
        assert.equal(requests[0].method, 'POST');
        assert.equal(requests[0].headers['X-WeWeb-Editor-Request'], '1');
        assert.equal(JSON.stringify(requests).includes('sb_secret_'), false);
        assert.equal(requests.length, 1);
    });

test('removes server proxy helpers and secret SDK initialization from the published plugin', async () => {
    const published = source.replace(/\/\* wwEditor:start \*\/[\s\S]*?\/\* wwEditor:end \*\//g, '');
    assert.equal(published.includes('async requestLegacyAdmin('), false);
    assert.equal(published.includes("path: '/legacy/supabaseAuth/schema'"), false);
    assert.equal(published.includes('createClient(runtimeProjectUrl, effectivePrivateKey)'), false);
    const { plugin, clients, requests, browserCalls } = fixture('sb_secret_fixture', published);
    await plugin.load('https://fixture.supabase.co', 'sb_publishable_fixture', 'sb_secret_fixture');
    assert.deepEqual(clients, ['sb_publishable_fixture']);
    assert.ok(plugin.publicInstance);
    assert.equal(plugin.privateInstance, null);
    assert.equal(requests.length, 0);
    assert.equal(browserCalls.length, 0);
});

test('shows the sanitized backend explanation rather than the Axios transport error', async () => {
    const { plugin } = fixture();
    plugin.requestAPI = async () => { throw { response: { data: { message: 'A user with this email address has already been registered' } } }; };
    await assert.rejects(plugin.requestLegacyAdmin('createUser'), /already been registered/);
});

test('keeps a provider explanation literal when admin notifications render HTML', async () => {
    const { plugin } = fixture();
    plugin.requestAPI = async () => { throw { response: { data: { message: '<img src=x onerror="alert(1)"> & \'text\'' } } }; };
    await assert.rejects(plugin.requestLegacyAdmin('createUser'), error => {
        assert.equal(error.message, '&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &#39;text&#39;');
        assert.equal(error.message.includes('<'), false);
        return true;
    });
});

test('returns roles for the entire list without a request per user', async () => {
    const { plugin, requests } = fixture();
    plugin.switchAdmin(true);
    const result = await plugin._adminGetUsers();
    assert.deepEqual(result, [{ id: USER, roles: [{ id: 2 }] }]);
    assert.equal(requests.length, 1);
});

test('legacy admin results preserve the real account identity over end-user metadata', async () => {
    const { plugin } = fixture('legacy-jwt');
    plugin.switchAdmin(true);
    const user = { id: USER, email: 'real@example.test', created_at: 'real-date', user_metadata: { id: 'forged', email: 'forged@example.test', createdAt: 'forged-date', name: 'QA' } };
    plugin.privateInstance = { auth: { admin: {
        listUsers: async () => ({ data: { users: [user] } }),
        createUser: async () => ({ data: { user } }),
        updateUserById: async () => ({ data: { user } }),
    } } };
    plugin._adminGetUserRoles = async () => [];
    for (const mapped of [
        ...(await plugin._adminGetUsers()),
        await plugin._adminCreateUser({ email: user.email, name: 'QA', attributes: [], password: 'fixture' }),
        await plugin._adminUpdateUser(user, { email: user.email, name: 'QA', attributes: [] }),
    ]) {
        assert.equal(mapped.id, USER);
        assert.equal(mapped.email, user.email);
        assert.equal(mapped.name, 'QA');
    }
});

test('initialization awaits the redirect event that replaces its initial user refresh', async () => {
    let notify;
    const { plugin } = fixture(undefined, source, {
        onAuthStateChange(callback) {
            notify = callback;
        },
    });
    await plugin.load('http://localhost:54321', 'sb_publishable_fixture');
    const finishes = [];
    plugin.refreshAuthUser = () => new Promise(resolve => finishes.push(resolve));
    let initialized = false;
    const initial = plugin._initAuth().then(() => {
        initialized = true;
    });
    notify('SIGNED_IN', { user: { id: USER } });
    assert.equal(finishes.length, 2);
    finishes[0](false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(initialized, false);
    finishes[1]({ id: USER });
    await initial;
    assert.equal(plugin.pendingAuthRefresh, null);
});

test('sign out completes after an offline revocation only when the SDK removed the local session', async () => {
    const { plugin } = fixture();
    let session = { user: { id: USER } };
    plugin.publicInstance = {
        auth: {
            signOut: async () => ({ error: new Error('fixture offline') }),
            getSession: async () => ({ data: { session } }),
        },
    };
    await assert.rejects(plugin.signOut(), /fixture offline/);
    session = null;
    // A real SDK emits SIGNED_OUT when local removal completes, advancing the revision.
    plugin.publicInstance.auth.signOut = async () => {
        plugin.authRevision++;
        return { error: new Error('fixture offline') };
    };
    await plugin.signOut();
});

const PAGE = '22222222-2222-4222-8222-222222222222';

test('Preview signs in through the editor and waits for the signed-in user and roles', async () => {
    let notify;
    const session = { user: { id: USER } };
    const { plugin, wwLib } = fixture(undefined, source, {
        onAuthStateChange(callback) {
            notify = callback;
        },
        getSession: async () => ({ data: { session } }),
    });
    const data = { provider: 'google', url: 'https://fixture.supabase.co/auth/v1/authorize' };
    wwLib.wwVariable = { getValue: () => null };
    wwLib.editor = {
        isolatedCanvas: true,
        supabasePreviewAuth: async () => ({}),
        embeddedAuthCallback: page => `https://editor.example/${page}`,
        async signInWithSupabaseProvider(auth, { provider, options }) {
            assert.equal(auth, plugin.publicInstance.auth);
            assert.equal(provider, 'google');
            assert.equal(options.redirectTo, `https://editor.example/${PAGE}`);
            assert.equal(options.scopes, 'email');
            assert.equal(options.queryParams.prompt, 'select_account');
            assert.equal(options.skipBrowserRedirect, false);
            notify('SIGNED_IN', session);
            return data;
        },
    };
    await plugin.load('https://fixture.supabase.co', 'sb_publishable_fixture');
    plugin.getUserRoles = async () => {
        await new Promise(resolve => setImmediate(resolve));
        return [{ id: 2 }];
    };
    const result = await plugin.signInProvider({
        provider: 'google',
        redirectPage: PAGE,
        scopes: 'email',
        queryParams: [{ key: 'prompt', value: 'select_account' }],
        skipBrowserRedirect: false,
    });
    assert.equal(result, data);
    assert.equal(plugin.user.id, USER);
    assert.equal(plugin.user.roles[0].id, 2);
    assert.equal(plugin.isAuthenticated, true);
});

test('Preview preserves the Redirect URLs hint from the editor without retrying OAuth', async () => {
    const { plugin, wwLib } = fixture();
    plugin.publicInstance = { auth: {} };
    const error = new Error('Add https://editor.example/ to Redirect URLs.', {
        cause: { code: 'AUTH_POPUP_NO_RESPONSE' },
    });
    wwLib.editor = {
        embeddedAuthCallback: page => `https://editor.example/${page || ''}`,
        async signInWithSupabaseProvider(auth, { options }) {
            assert.equal(options.redirectTo, 'https://editor.example/');
            throw error;
        },
    };
    await assert.rejects(plugin.signInProvider({ provider: 'google' }), actual => actual === error);
});

test('older Preview keeps the canvas redirect and the SDK options', async () => {
    const { plugin, wwLib } = fixture();
    wwLib.editor = { isolatedCanvas: true, previewPageUrl: page => `https://canvas.example/${page}` };
    wwLib.store = { websiteData: { page: { id: PAGE } } };
    const queryParams = { prompt: 'consent' };
    const data = { provider: 'google', url: 'https://fixture.supabase.co/auth/v1/authorize' };
    plugin.publicInstance = {
        auth: {
            async signInWithOAuth({ options }) {
                assert.equal(options.redirectTo, `https://canvas.example/${PAGE}`);
                assert.equal(options.queryParams, queryParams);
                assert.equal(options.skipBrowserRedirect, true);
                return { data };
            },
        },
    };
    assert.equal(await plugin.signInProvider({ provider: 'google', queryParams, skipBrowserRedirect: true }), data);
});

test('published apps let the SDK redirect to the selected page in the same tab', async () => {
    const published = source.replace(/\/\* wwEditor:start \*\/[\s\S]*?\/\* wwEditor:end \*\//g, '');
    const { plugin, wwLib, window } = fixture(undefined, published);
    window.location = { origin: 'https://app.example' };
    wwLib.wwPageHelper = { getPagePath: page => (page === PAGE ? '/welcome' : '/') };
    plugin.publicInstance = {
        auth: {
            async signInWithOAuth({ provider, options }) {
                assert.equal(options.redirectTo, 'https://app.example/welcome');
                assert.equal(options.skipBrowserRedirect, undefined);
                return { data: { provider } };
            },
        },
    };
    const result = await plugin.signInProvider({ provider: 'google', redirectPage: PAGE });
    assert.equal(result.provider, 'google');
});

test('Preview with skipBrowserRedirect returns the sign-in URL without opening the editor window', async () => {
    const { plugin, wwLib } = fixture();
    const data = { provider: 'google', url: 'https://fixture.supabase.co/auth/v1/authorize' };
    wwLib.editor = {
        isolatedCanvas: true,
        previewPageUrl: page => `https://canvas.example/${page}`,
        embeddedAuthCallback: page => `https://editor.example/${page || ''}`,
        async signInWithSupabaseProvider() {
            throw new Error('the editor window must not open');
        },
    };
    wwLib.store = { websiteData: { page: { id: PAGE } } };
    plugin.publicInstance = {
        auth: {
            async signInWithOAuth({ options }) {
                assert.equal(options.skipBrowserRedirect, true);
                assert.equal(options.redirectTo, `https://canvas.example/${PAGE}`);
                return { data };
            },
        },
    };
    assert.equal(await plugin.signInProvider({ provider: 'google', skipBrowserRedirect: true }), data);
});
