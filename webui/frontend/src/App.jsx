import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  ConfigProvider,
  Drawer,
  Input,
  Layout,
  Menu,
  Space,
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
  CodeOutlined,
  DashboardOutlined,
  FileProtectOutlined,
  GlobalOutlined,
  HistoryOutlined,
  LinkOutlined,
  LockOutlined,
  LogoutOutlined,
  SafetyOutlined,
  SwapOutlined,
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
import SubscriptionPage from './components/SubscriptionPage';
import RoutingPage from './components/RoutingPage';
import DnsPage from './components/DnsPage';
import RulesPage from './components/RulesPage';
import TrafficPage from './components/TrafficPage';
import NotifyPage from './components/NotifyPage';
import BackupsPage from './components/BackupsPage';

const { Header, Sider, Content } = Layout;
const { Title, Text } = Typography;

export default function App() {
  const [dark, setDark] = useState(() => getThemeMode() === 'dark');
  const [authed, setAuthed] = useState(false);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [secretInput, setSecretInput] = useState('');
  const [loginLoading, setLoginLoading] = useState(false);

  const [activeKey, setActiveKey] = useState('overview');
  const [status, setStatus] = useState(null);
  const [config, setConfig] = useState(null);
  const [subscriptions, setSubscriptions] = useState([]);
  const [savedCustomRules, setSavedCustomRules] = useState('');
  const [draftCustomRules, setDraftCustomRules] = useState('');

  const [logDrawerOpen, setLogDrawerOpen] = useState(false);
  const [logTitle, setLogTitle] = useState('执行日志');
  const [logContent, setLogContent] = useState('');
  const [logOk, setLogOk] = useState(true);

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
    setLogDrawerOpen(true);
  };

  const handleQuickAddRule = (ruleLine) => {
    setDraftCustomRules((prev) => {
      const base = (prev || '').trimEnd();
      if (base.includes(ruleLine)) return prev;
      return base ? `${base}\n${ruleLine}\n` : `${ruleLine}\n`;
    });
    setActiveKey('rules');
    message.info(`已添加到自定义规则草稿：${ruleLine}，请核对后点击「保存并快速生效」`);
  };

  const metacubexdUrl = `${window.location.protocol}//${window.location.hostname}:${status?.webui_port || '8080'}`;
  const upd = status?.update_status;

  return (
    <ConfigProvider
      locale={zhCN}
      theme={{
        algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
        token: {
          colorPrimary: '#1677ff',
          borderRadius: 8,
        },
      }}
    >
      {checkingAuth ? (
        <Layout style={{ minHeight: '100vh', alignItems: 'center', justifyContent: 'center' }}>
          <Text type="secondary">正在连接 Slipstream 管理控制台...</Text>
        </Layout>
      ) : !authed ? (
        <Layout style={{ minHeight: '100vh', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
          <Card style={{ width: '100%', maxWidth: 420 }}>
            <Space direction="vertical" size={16} style={{ width: '100%' }}>
              <div style={{ textAlign: 'center' }}>
                <Title level={3} style={{ marginBottom: 4 }}>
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
        <Layout style={{ minHeight: '100vh' }}>
          <Sider breakpoint="lg" collapsedWidth="0" theme={dark ? 'dark' : 'light'}>
            <div style={{ padding: '18px 20px', fontWeight: 700, fontSize: 17, display: 'flex', alignItems: 'center', gap: 8 }}>
              <span>Slipstream</span>
              <Tag color="blue" style={{ margin: 0 }}>
                v{status?.version || '-'}
              </Tag>
            </div>
            <Menu
              mode="inline"
              selectedKeys={[activeKey]}
              onClick={({ key }) => setActiveKey(key)}
              items={[
                { key: 'overview', icon: <DashboardOutlined />, label: '状态总览' },
                { key: 'traffic', icon: <SwapOutlined />, label: '代理记录' },
                { key: 'sub', icon: <ApiOutlined />, label: '机场订阅' },
                { key: 'routing', icon: <GlobalOutlined />, label: '区域与分流' },
                { key: 'dns', icon: <SafetyOutlined />, label: 'DNS 与去广告' },
                { key: 'rules', icon: <FileProtectOutlined />, label: '规则与预览' },
                { key: 'notify', icon: <BellOutlined />, label: '告警与巡检' },
                { key: 'backups', icon: <HistoryOutlined />, label: '备份与回滚' },
              ]}
            />
          </Sider>

          <Layout>
            <Header
              style={{
                padding: '0 20px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                background: dark ? '#141414' : '#ffffff',
                borderBottom: `1px solid ${dark ? '#303030' : '#f0f0f0'}`,
              }}
            >
              <Text strong style={{ fontSize: 15 }}>
                旁路由透明网关管理中心
              </Text>
              <Space size={12}>
                <Button
                  size="small"
                  icon={<LinkOutlined />}
                  href={metacubexdUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  metacubexd
                </Button>
                <Button size="small" icon={<CodeOutlined />} onClick={() => setLogDrawerOpen(true)}>
                  执行日志
                </Button>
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

            <Content style={{ padding: 20, maxWidth: 1120, width: '100%', margin: '0 auto' }}>
              {status && !status.subscription_configured && (
                <Alert
                  type="warning"
                  showIcon
                  style={{ marginBottom: 16 }}
                  message="当前尚未配置机场订阅链接，系统处于待配置直连模式"
                  action={
                    <Button size="small" type="primary" onClick={() => setActiveKey('sub')}>
                      前往配置机场
                    </Button>
                  }
                />
              )}

              {upd && (upd.slipstream_has_update || upd.mihomo_has_update) && (
                <Alert
                  type="info"
                  showIcon
                  style={{ marginBottom: 16 }}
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
                      <Button size="small" type="primary" onClick={() => setActiveKey('overview')}>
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
                  onUnauthorized={handleUnauthorized}
                />
              </div>
              <div style={{ display: activeKey === 'traffic' ? 'block' : 'none' }}>
                <TrafficPage
                  active={activeKey === 'traffic'}
                  onQuickAddRule={handleQuickAddRule}
                  onUnauthorized={handleUnauthorized}
                />
              </div>
              <div style={{ display: activeKey === 'sub' ? 'block' : 'none' }}>
                <SubscriptionPage
                  subscriptions={subscriptions}
                  config={config}
                  onSaved={loadAll}
                  onLog={handleLog}
                  onUnauthorized={handleUnauthorized}
                />
              </div>
              <div style={{ display: activeKey === 'routing' ? 'block' : 'none' }}>
                <RoutingPage
                  active={activeKey === 'routing'}
                  onApplied={loadAll}
                  onLog={handleLog}
                  onUnauthorized={handleUnauthorized}
                />
              </div>
              <div style={{ display: activeKey === 'dns' ? 'block' : 'none' }}>
                <DnsPage
                  active={activeKey === 'dns'}
                  onApplied={loadAll}
                  onLog={handleLog}
                  onUnauthorized={handleUnauthorized}
                />
              </div>
              <div style={{ display: activeKey === 'rules' ? 'block' : 'none' }}>
                <RulesPage
                  raw={draftCustomRules}
                  savedRaw={savedCustomRules}
                  onChangeRaw={setDraftCustomRules}
                  onSaved={loadAll}
                  onLog={handleLog}
                  onUnauthorized={handleUnauthorized}
                />
              </div>
              <div style={{ display: activeKey === 'notify' ? 'block' : 'none' }}>
                <NotifyPage
                  config={config}
                  onSaved={loadAll}
                  onLog={handleLog}
                  onUnauthorized={handleUnauthorized}
                />
              </div>
              <div style={{ display: activeKey === 'backups' ? 'block' : 'none' }}>
                <BackupsPage
                  backups={status?.backups}
                  onRolledBack={loadAll}
                  onLog={handleLog}
                  onUnauthorized={handleUnauthorized}
                />
              </div>
            </Content>
          </Layout>

          <Drawer
            title={
              <Space>
                <span>{logTitle}</span>
                <Tag color={logOk ? 'success' : 'error'}>{logOk ? '成功' : '失败'}</Tag>
              </Space>
            }
            placement="bottom"
            height={340}
            open={logDrawerOpen}
            onClose={() => setLogDrawerOpen(false)}
          >
            <pre
              style={{
                margin: 0,
                padding: 12,
                borderRadius: 6,
                background: dark ? '#000' : '#0f172a',
                color: '#e2e8f0',
                fontSize: 12,
                overflow: 'auto',
                maxHeight: 240,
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
