import React, { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfigProvider,
  Drawer,
  Input,
  Layout,
  Menu,
  Space,
  Spin,
  Switch,
  Tag,
  Typography,
  message,
  theme,
} from 'antd';
import zhCN from 'antd/locale/zh_CN';
import {
  ApiOutlined,
  BellOutlined,
  BulbOutlined,
  CloudServerOutlined,
  CodeOutlined,
  DashboardOutlined,
  DatabaseOutlined,
  FileProtectOutlined,
  GlobalOutlined,
  HistoryOutlined,
  LaptopOutlined,
  LinkOutlined,
  LockOutlined,
  LogoutOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  PieChartOutlined,
  SafetyOutlined,
  SwapOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import {
  apiRequest,
  clearSecret,
  getSecret,
  getThemeMode,
  setSecret,
  setThemeMode,
} from './api';
import OverviewPage from './components/OverviewPage';

const AnalyticsPage = lazy(() => import('./components/AnalyticsPage'));
const TrafficPage = lazy(() => import('./components/TrafficPage'));
const DevicesPage = lazy(() => import('./components/DevicesPage'));
const SubscriptionPage = lazy(() => import('./components/SubscriptionPage'));
const RoutingPage = lazy(() => import('./components/RoutingPage'));
const SmartRoutePage = lazy(() => import('./components/SmartRoutePage'));
const IngressPage = lazy(() => import('./components/IngressPage'));
const DnsPage = lazy(() => import('./components/DnsPage'));
const RulesPage = lazy(() => import('./components/RulesPage'));
const NotifyPage = lazy(() => import('./components/NotifyPage'));
const BackupsPage = lazy(() => import('./components/BackupsPage'));

const { Header, Sider, Content } = Layout;
const { Title, Text } = Typography;

const PAGE_TITLES = {
  overview: { title: '状态总览', desc: '容器健康、策略快捷切换、延迟拨测与操作审计' },
  analytics: { title: '流量分析', desc: '服务商归因统计（Google/Apple/AI 等）、Top 网站与设备流量透视' },
  traffic: { title: '代理记录', desc: '实时活跃连接与最近 500 条分流历史排查' },
  devices: { title: '设备与守护', desc: '局域网设备命名与专属分流、异常流量哨兵与 Tailscale 远程回家' },
  sub: { title: '机场订阅', desc: '多机场 SQLite 管理、内容测速与一键应用' },
  routing: { title: '区域与分流', desc: '节点家宽/专线画像、多维地区策略组与业务服务分流' },
  smart: { title: '智能竞速', desc: '直连 vs 多区域代理 TTFB 竞速建模、省流判断与一键优化' },
  ingress: { title: '内网反代', desc: 'Split-Horizon DNS + Caddy HTTPS 反向代理，Cloudflare Tunnel 域名内网直达' },
  dns: { title: 'DNS 与去广告', desc: 'ARC 缓存优化、加密 DoH/DoQ、内网 Hosts 与 .mrs 去广告' },
  rules: { title: '规则与预览', desc: '自定义例外规则可视化管理、体检修复与命中测试' },
  notify: { title: '告警与巡检', desc: '多渠道告警通知、自愈阈值与自动静默更新' },
  backups: { title: '备份与回滚', desc: '历史配置快照管理与一键安全回滚' },
};

function PageLoading() {
  return (
    <div style={{ padding: 64, textAlign: 'center' }}>
      <Spin tip="加载模块中..." />
    </div>
  );
}

export default function App() {
  const [dark, setDark] = useState(() => getThemeMode() === 'dark');
  const [collapsed, setCollapsed] = useState(false);
  const [authed, setAuthed] = useState(false);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [secretInput, setSecretInput] = useState('');
  const [loginLoading, setLoginLoading] = useState(false);

  const [activeKey, setActiveKey] = useState('overview');
  const [mountedKeys, setMountedKeys] = useState({ overview: true });
  const [status, setStatus] = useState(null);
  const [config, setConfig] = useState(null);
  const [subscriptions, setSubscriptions] = useState([]);
  const [savedCustomRules, setSavedCustomRules] = useState('');
  const [draftCustomRules, setDraftCustomRules] = useState('');

  const [logDrawerOpen, setLogDrawerOpen] = useState(false);
  const [logTitle, setLogTitle] = useState('执行日志');
  const [logContent, setLogContent] = useState('');
  const [logOk, setLogOk] = useState(true);
  const [hasUnreadErrorLog, setHasUnreadErrorLog] = useState(false);

  const selectTab = (key) => {
    setActiveKey(key);
    setMountedKeys((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  };

  const handleUnauthorized = useCallback(() => {
    setAuthed(false);
    message.warning('鉴权失败或密钥已更新，请重新登录');
  }, []);

  const loadAll = useCallback(async () => {
    try {
      const [sRes, cRes, subRes] = await Promise.all([
        apiRequest('/api/status', { onUnauthorized: handleUnauthorized }),
        apiRequest('/api/config', { onUnauthorized: handleUnauthorized }),
        apiRequest('/api/subscriptions', { onUnauthorized: handleUnauthorized }),
      ]);
      if (sRes.ok) setStatus(sRes.data);
      if (cRes.ok) {
        setConfig(cRes.data.config || {});
        const rulesText = cRes.data.custom_rules || '';
        setSavedCustomRules(rulesText);
        setDraftCustomRules(rulesText);
      }
      if (subRes.ok) setSubscriptions(subRes.data.subscriptions || []);
    } catch (_) {
      // handled in apiRequest
    }
  }, [handleUnauthorized]);

  useEffect(() => {
    (async () => {
      if (!getSecret()) {
        setCheckingAuth(false);
        return;
      }
      try {
        const res = await apiRequest('/api/auth/check');
        if (res.ok) {
          setAuthed(true);
          await loadAll();
        }
      } catch (_) {
        // stay logged out
      } finally {
        setCheckingAuth(false);
      }
    })();
  }, [loadAll]);

  const handleLogin = async () => {
    const val = secretInput.trim();
    if (!val) {
      message.warning('请输入 API_SECRET');
      return;
    }
    setLoginLoading(true);
    setSecret(val);
    try {
      const res = await apiRequest('/api/auth/check');
      if (res.ok) {
        setAuthed(true);
        await loadAll();
        message.success('登录成功');
      }
    } catch (_) {
      clearSecret();
      message.error('API_SECRET 校验失败，请检查 .env 中的配置');
    } finally {
      setLoginLoading(false);
    }
  };

  const handleLogout = () => {
    clearSecret();
    setAuthed(false);
    setSecretInput('');
  };

  const toggleTheme = (checked) => {
    setDark(checked);
    setThemeMode(checked ? 'dark' : 'light');
  };

  const handleLog = (title, output, ok) => {
    setLogTitle(title);
    setLogContent(output);
    setLogOk(ok);
    setHasUnreadErrorLog(!ok);
    setLogDrawerOpen(true);
  };

  const handleQuickAddRule = (ruleLine) => {
    setDraftCustomRules((prev) => {
      const base = (prev || '').trimEnd();
      if (base.includes(ruleLine)) return prev;
      return base ? `${base}\n${ruleLine}\n` : `${ruleLine}\n`;
    });
    selectTab('rules');
    message.info(`已添加到自定义规则草稿：${ruleLine}，请核对后点击「保存并快速生效」`);
  };

  const metacubexdUrl = `${window.location.protocol}//${window.location.hostname}:${status?.webui_port || '8080'}`;
  const upd = status?.update_status;
  const coreRunning = status?.containers?.['slipstream-core']?.status === 'running';
  const pageMeta = PAGE_TITLES[activeKey] || PAGE_TITLES.overview;
  const rulesDirty = draftCustomRules !== savedCustomRules;

  const canvasBg = dark ? '#0b0f19' : '#f4f6f9';
  const siderBg = dark ? '#111622' : '#ffffff';
  const headerBg = dark ? 'rgba(17, 22, 34, 0.85)' : 'rgba(255, 255, 255, 0.86)';
  const borderCol = dark ? '#1f2937' : '#e8ecf2';

  return (
    <ConfigProvider
      locale={zhCN}
      theme={{
        algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
        token: {
          colorPrimary: '#1677ff',
          borderRadius: 10,
          colorBgContainer: dark ? '#141a26' : '#ffffff',
        },
      }}
    >
      {checkingAuth ? (
        <Layout style={{ minHeight: '100vh', alignItems: 'center', justifyContent: 'center', background: canvasBg }}>
          <Spin size="large" tip="正在连接 Slipstream 管理控制台..." />
        </Layout>
      ) : !authed ? (
        <Layout
          style={{
            minHeight: '100vh',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
            background: dark
              ? 'radial-gradient(circle at top, #172554 0%, #090d16 65%)'
              : 'radial-gradient(circle at top, #dbeafe 0%, #f4f6f9 70%)',
          }}
        >
          <Card className="slipstream-card-soft" style={{ width: '100%', maxWidth: 420 }}>
            <Space direction="vertical" size={18} style={{ width: '100%' }}>
              <div style={{ textAlign: 'center' }}>
                <div className="slipstream-logo" style={{ width: 46, height: 46, fontSize: 22, margin: '0 auto 12px' }}>
                  S
                </div>
                <Title level={3} style={{ margin: '0 0 4px' }}>
                  Slipstream 管理控制台
                </Title>
                <Text type="secondary">请输入 .env 中的 API_SECRET（由 setup.sh 自动生成）</Text>
              </div>
              <Input.Password
                size="large"
                prefix={<LockOutlined />}
                placeholder="粘贴 API_SECRET"
                value={secretInput}
                onChange={(e) => setSecretInput(e.target.value)}
                onPressEnter={handleLogin}
              />
              <Button type="primary" size="large" block loading={loginLoading} onClick={handleLogin}>
                登录控制台
              </Button>
            </Space>
          </Card>
        </Layout>
      ) : (
        <Layout style={{ minHeight: '100vh', background: canvasBg }}>
          <Sider
            className="slipstream-sider"
            width={236}
            collapsedWidth={68}
            collapsible
            collapsed={collapsed}
            trigger={null}
            breakpoint="lg"
            onBreakpoint={(broken) => setCollapsed(broken)}
            theme={dark ? 'dark' : 'light'}
            style={{
              background: siderBg,
              borderRight: `1px solid ${borderCol}`,
            }}
          >
            <div
              className="slipstream-brand"
              style={{
                justifyContent: collapsed ? 'center' : 'flex-start',
                borderBottom: `1px solid ${borderCol}`,
              }}
            >
              <span className="slipstream-logo">S</span>
              {!collapsed && (
                <div style={{ lineHeight: 1.2, overflow: 'hidden' }}>
                  <div style={{ fontWeight: 700, fontSize: 15, letterSpacing: '-0.01em' }}>Slipstream</div>
                  <Text type="secondary" style={{ fontSize: 11 }}>
                    透明网关控制台
                  </Text>
                </div>
              )}
            </div>

            <Menu
              mode="inline"
              inlineCollapsed={collapsed}
              selectedKeys={[activeKey]}
              onClick={({ key }) => selectTab(key)}
              style={{ borderRight: 0 }}
              items={[
                {
                  type: 'group',
                  label: collapsed ? '' : '监控与分析',
                  children: [
                    { key: 'overview', icon: <DashboardOutlined />, label: '状态总览' },
                    { key: 'analytics', icon: <PieChartOutlined />, label: '流量分析' },
                    { key: 'traffic', icon: <SwapOutlined />, label: '代理记录' },
                    { key: 'devices', icon: <LaptopOutlined />, label: '设备与守护' },
                  ],
                },
                {
                  type: 'group',
                  label: collapsed ? '' : '网络与分流',
                  children: [
                    { key: 'sub', icon: <ApiOutlined />, label: '机场订阅' },
                    { key: 'routing', icon: <GlobalOutlined />, label: '区域与分流' },
                    { key: 'smart', icon: <ThunderboltOutlined />, label: '智能竞速' },
                    { key: 'ingress', icon: <CloudServerOutlined />, label: '内网反代' },
                    { key: 'dns', icon: <SafetyOutlined />, label: 'DNS 与去广告' },
                    {
                      key: 'rules',
                      icon: <FileProtectOutlined />,
                      label: rulesDirty ? <Badge dot offset={[6, 2]}>规则与预览</Badge> : '规则与预览',
                    },
                  ],
                },
                {
                  type: 'group',
                  label: collapsed ? '' : '系统运维',
                  children: [
                    { key: 'notify', icon: <BellOutlined />, label: '告警与巡检' },
                    { key: 'backups', icon: <HistoryOutlined />, label: '备份与回滚' },
                  ],
                },
              ]}
            />

            {!collapsed && (
              <div
                className="slipstream-sider-footer"
                style={{
                  background: dark ? 'rgba(255,255,255,0.04)' : '#f8fafc',
                  border: `1px solid ${borderCol}`,
                }}
              >
                <Space direction="vertical" size={4} style={{ width: '100%' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <Badge status={coreRunning ? 'processing' : 'error'} text={coreRunning ? '核心运行中' : '核心离线'} />
                    <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>v{status?.version || '-'}</Tag>
                  </div>
                  <Text type="secondary" style={{ fontSize: 11 }}>
                    机场 {status?.subscription_count ?? 0}/{status?.subscription_total ?? 0} · SQLite 存储
                  </Text>
                </Space>
              </div>
            )}
          </Sider>

          <Layout style={{ background: canvasBg }}>
            <Header
              className="slipstream-header"
              style={{
                background: headerBg,
                borderBottom: `1px solid ${borderCol}`,
              }}
            >
              <Space size={12}>
                <Button
                  type="text"
                  size="small"
                  icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
                  onClick={() => setCollapsed(!collapsed)}
                />
                <Text strong style={{ fontSize: 16 }}>{pageMeta.title}</Text>
                <Text type="secondary" style={{ fontSize: 12 }} className="hide-sm">
                  {pageMeta.desc}
                </Text>
              </Space>

              <Space size={10}>
                <Tag color={coreRunning ? 'success' : 'error'} style={{ margin: 0 }}>
                  <Badge status={coreRunning ? 'processing' : 'error'} />{' '}
                  {coreRunning ? `mihomo ${status?.mihomo_version || ''}` : '离线'}
                </Tag>
                <Button
                  size="small"
                  icon={<LinkOutlined />}
                  href={metacubexdUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  metacubexd
                </Button>
                <Badge dot={hasUnreadErrorLog}>
                  <Button
                    size="small"
                    icon={<CodeOutlined />}
                    onClick={() => {
                      setHasUnreadErrorLog(false);
                      setLogDrawerOpen(true);
                    }}
                  >
                    日志
                  </Button>
                </Badge>
                <Switch
                  size="small"
                  checked={dark}
                  onChange={toggleTheme}
                  checkedChildren={<BulbOutlined />}
                  unCheckedChildren={<BulbOutlined />}
                />
                <Button size="small" icon={<LogoutOutlined />} onClick={handleLogout}>
                  退出
                </Button>
              </Space>
            </Header>

            <Content style={{ padding: '20px 24px 36px', maxWidth: 1480, width: '100%', margin: '0 auto' }}>
              {status && !status.subscription_configured && (
                <Alert
                  type="warning"
                  showIcon
                  style={{ marginBottom: 16, borderRadius: 10 }}
                  message="当前尚未配置启用的机场订阅，系统处于待配置直连模式"
                  action={
                    <Button size="small" type="primary" onClick={() => selectTab('sub')}>
                      前往添加机场
                    </Button>
                  }
                />
              )}

              {upd && (upd.slipstream_has_update || upd.mihomo_has_update) && (
                <Alert
                  type="info"
                  showIcon
                  style={{ marginBottom: 16, borderRadius: 10 }}
                  message={[
                    upd.slipstream_has_update
                      ? `Slipstream 发现新版本 ${upd.slipstream_latest}（当前 v${upd.slipstream_current}）`
                      : null,
                    upd.mihomo_has_update
                      ? `mihomo 发现新版本 ${upd.mihomo_latest}（当前 ${upd.mihomo_current}）`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' ｜ ')}
                  action={
                    upd.slipstream_has_update ? (
                      <Button size="small" type="primary" onClick={() => selectTab('overview')}>
                        前往一键更新
                      </Button>
                    ) : null
                  }
                />
              )}

              <div style={{ display: activeKey === 'overview' ? 'block' : 'none' }}>
                <OverviewPage
                  status={status}
                  onRefresh={loadAll}
                  onLog={handleLog}
                  onNavigate={selectTab}
                  onUnauthorized={handleUnauthorized}
                />
              </div>

              <Suspense fallback={<PageLoading />}>
                {mountedKeys.analytics && (
                  <div style={{ display: activeKey === 'analytics' ? 'block' : 'none' }}>
                    <AnalyticsPage active={activeKey === 'analytics'} onUnauthorized={handleUnauthorized} />
                  </div>
                )}
                {mountedKeys.traffic && (
                  <div style={{ display: activeKey === 'traffic' ? 'block' : 'none' }}>
                    <TrafficPage
                      active={activeKey === 'traffic'}
                      onQuickAddRule={handleQuickAddRule}
                      onUnauthorized={handleUnauthorized}
                    />
                  </div>
                )}
                {mountedKeys.devices && (
                  <div style={{ display: activeKey === 'devices' ? 'block' : 'none' }}>
                    <DevicesPage
                      active={activeKey === 'devices'}
                      onApplied={loadAll}
                      onLog={handleLog}
                      onUnauthorized={handleUnauthorized}
                    />
                  </div>
                )}
                {mountedKeys.sub && (
                  <div style={{ display: activeKey === 'sub' ? 'block' : 'none' }}>
                    <SubscriptionPage
                      subscriptions={subscriptions}
                      config={config}
                      onSaved={loadAll}
                      onLog={handleLog}
                      onUnauthorized={handleUnauthorized}
                    />
                  </div>
                )}
                {mountedKeys.routing && (
                  <div style={{ display: activeKey === 'routing' ? 'block' : 'none' }}>
                    <RoutingPage
                      active={activeKey === 'routing'}
                      onApplied={loadAll}
                      onLog={handleLog}
                      onUnauthorized={handleUnauthorized}
                    />
                  </div>
                )}
                {mountedKeys.smart && (
                  <div style={{ display: activeKey === 'smart' ? 'block' : 'none' }}>
                    <SmartRoutePage
                      active={activeKey === 'smart'}
                      onApplied={loadAll}
                      onLog={handleLog}
                      onUnauthorized={handleUnauthorized}
                    />
                  </div>
                )}
                {mountedKeys.ingress && (
                  <div style={{ display: activeKey === 'ingress' ? 'block' : 'none' }}>
                    <IngressPage
                      active={activeKey === 'ingress'}
                      onApplied={loadAll}
                      onLog={handleLog}
                      onUnauthorized={handleUnauthorized}
                    />
                  </div>
                )}
                {mountedKeys.dns && (
                  <div style={{ display: activeKey === 'dns' ? 'block' : 'none' }}>
                    <DnsPage
                      active={activeKey === 'dns'}
                      onApplied={loadAll}
                      onLog={handleLog}
                      onUnauthorized={handleUnauthorized}
                    />
                  </div>
                )}
                {mountedKeys.rules && (
                  <div style={{ display: activeKey === 'rules' ? 'block' : 'none' }}>
                    <RulesPage
                      active={activeKey === 'rules'}
                      raw={draftCustomRules}
                      savedRaw={savedCustomRules}
                      onChangeRaw={setDraftCustomRules}
                      onSaved={loadAll}
                      onLog={handleLog}
                      onUnauthorized={handleUnauthorized}
                    />
                  </div>
                )}
                {mountedKeys.notify && (
                  <div style={{ display: activeKey === 'notify' ? 'block' : 'none' }}>
                    <NotifyPage
                      config={config}
                      onSaved={loadAll}
                      onLog={handleLog}
                      onUnauthorized={handleUnauthorized}
                    />
                  </div>
                )}
                {mountedKeys.backups && (
                  <div style={{ display: activeKey === 'backups' ? 'block' : 'none' }}>
                    <BackupsPage
                      backups={status?.backups}
                      onRolledBack={loadAll}
                      onLog={handleLog}
                      onUnauthorized={handleUnauthorized}
                    />
                  </div>
                )}
              </Suspense>
            </Content>
          </Layout>

          <Drawer
            title={
              <Space>
                <DatabaseOutlined />
                <span>{logTitle}</span>
                <Tag color={logOk ? 'success' : 'error'}>{logOk ? '成功' : '失败'}</Tag>
              </Space>
            }
            placement="bottom"
            height={360}
            open={logDrawerOpen}
            onClose={() => setLogDrawerOpen(false)}
          >
            <pre
              style={{
                margin: 0,
                padding: 12,
                borderRadius: 8,
                background: dark ? '#000' : '#0f172a',
                color: '#e2e8f0',
                fontSize: 12,
                overflow: 'auto',
                maxHeight: 260,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              {logContent || '暂无执行日志。'}
            </pre>
          </Drawer>
        </Layout>
      )}
    </ConfigProvider>
  );
}
