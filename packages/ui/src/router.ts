import { createRouter, createWebHashHistory } from 'vue-router'
import AppShell from './components/AppShell.vue'
import { useAuth } from './composables/useAuth.js'
import AddPluginPage from './pages/AddPluginPage.vue'
import DebugPage from './pages/DebugPage.vue'
import LoginPage from './pages/LoginPage.vue'
import OverviewPage from './pages/OverviewPage.vue'
import PluginsPage from './pages/PluginsPage.vue'
import PluginUiPage from './pages/PluginUiPage.vue'
import StoragePage from './pages/StoragePage.vue'

/** hash 路由：与 Worker 的保留路径（/webhook、/admin、/p）互不干扰，且不需要 SPA 回退 */
export const router = createRouter({
  history: createWebHashHistory(),
  // 等旧页淡出（AppShell 里的 160ms）再滚，免得旧页先跳到顶上再消失；前进后退回到原来的位置。
  // 同一页只换查询参数（页内标签）不滚
  scrollBehavior: (to, from, saved) =>
    to.path === from.path && !saved ? false : new Promise((resolve) => setTimeout(() => resolve(saved ?? { top: 0 }), 160)),
  routes: [
    { path: '/login', component: LoginPage, meta: { public: true } },
    {
      path: '/',
      component: AppShell,
      children: [
        { path: '', component: OverviewPage },
        { path: 'plugins', component: PluginsPage },
        // 含完整 SchemaForm，体积较大，按需加载
        { path: 'plugins/:name', component: () => import('./pages/PluginDetailPage.vue') },
        // 「添加插件」（插件市场 + 仓库链接）。不放在 plugins/ 下面：会和同名插件的详情页撞路由；
        // 路径保持 /market，文档站的「安装」按钮跳的是 /#/market?install=a,b
        { path: 'market', component: AddPluginPage },
        { path: 'plugin-ui/:name', component: PluginUiPage, meta: { embeddedPage: true } },
        { path: 'storage', component: StoragePage },
        { path: 'debug', component: DebugPage },
        // 含 uqr 与 QQ 面板/菜单编辑器，体积较大，按需加载
        { path: 'settings', component: () => import('./pages/SettingsPage.vue') },
      ],
    },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
})

router.beforeEach((to) => {
  const { loggedIn } = useAuth()
  if (!to.meta.public && !loggedIn.value) return { path: '/login', query: { redirect: to.fullPath } }
  if (to.path === '/login' && loggedIn.value) return '/'
  return true
})
