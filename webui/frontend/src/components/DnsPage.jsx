import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Col,
  Divider,
  Input,
  Row,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Typography,
  message,
} from 'antd';
import {
  ClockCircleOutlined,
  CloudSyncOutlined,
  DeleteOutlined,
  PlusOutlined,
  SafetyOutlined,
  SaveOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { apiRequest, formatDuration } from '../api';

const { Text } = Typography;
const { TextArea } = Input;

const ADBLOCK_PRESETS = [
  {
    label: 'MetaCubeX 官方广告聚合 (默认推荐，走 RULESET_BASE)',
    url: '',
  },
  {
    label: 'AWAvenue 秋风广告规则 (.mrs)',
    url: 'https://cdn.jsdelivr.net/gh/TG-Twilight/AWAvenue-Ads-Rule@main/Filters/AWAvenue-Ads-Rule-Clash.mrs',
  },
];

const UPSTREAM_PRESETS = [
  {
    label: '阿里 + 腾讯 DoH（稳健默认）',
    list: ['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query'],
  },
  {
    label: '阿里 DoQ + 腾讯 DoH（低延迟 QUIC）',
    list: ['quic://dns.alidns.com:853', 'https://doh.pub/dns-query'],
  },
  {
    label: '阿里 + 腾讯 + 360 DoH（三路并发）',
    list: ['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query', 'https://doh.360.cn/dns-query'],
  },
];

export default function DnsPage({ active, onApplied, onLog, onUnauthorized }) {
  const [adblockEnabled, setAdblockEnabled] = useState(true);
  const [adblockAction, setAdblockAction] = useState('REJECT');
  const [adblockUrl, setAdblockUrl] = useState('');
  const [cacheAlgo, setCacheAlgo] = useState('arc');
  const [useHosts, setUseHosts] = useState(true);
  const [defaultNsText, setDefaultNsText] = useState('223.5.5.5\n119.29.29.29');
  const [upstreamNsText, setUpstreamNsText] = useState('https://dns.alidns.com/dns-query\nhttps://doh.pub/dns-query');
  const [extraFakeIpText, setExtraFakeIpText] = useState('');
  const [hosts, setHosts] = useState([]);

  const [newHostDomain, setNewHostDomain] = useState('');
  const [newHostIp, setNewHostIp] = useState('');

  const [saving, setSaving] = useState(false);
  const [testDomain, setTestDomain] = useState('qq.com');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);

  const loadDns = useCallback(async () => {
    try {
      const res = await apiRequest('/api/dns', { onUnauthorized });
      if (res.ok && res.data.dns) {
        const d = res.data.dns;
        setAdblockEnabled(d.adblock_enabled !== false);
        setAdblockAction(d.adblock_action || 'REJECT');
        setAdblockUrl(d.adblock_ruleset_url || '');
        setCacheAlgo(d.cache_algorithm || 'arc');
        setUseHosts(d.use_hosts !== false);
        setDefaultNsText((d.default_nameserver || []).join('\n'));
        setUpstreamNsText((d.nameserver || []).join('\n'));
        setExtraFakeIpText((d.extra_fake_ip_filter || []).join('\n'));
        setHosts(d.hosts || []);
      }
    } catch (_) {
      // handled by apiRequest
    }
  }, [onUnauthorized]);

  useEffect(() => {
    if (active) {
      loadDns();
    }
  }, [active, loadDns]);

  const splitLines = (text) =>
    (text || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

  const handleAddHost = () => {
    const dom = newHostDomain.trim();
    const ip = newHostIp.trim();
    if (!dom || !ip) {
      message.warning('请输入内网域名和对应 IP');
      return;
    }
    if (hosts.some((h) => h.domain === dom)) {
      message.warning(`域名 ${dom} 已存在`);
      return;
    }
    setHosts([...hosts, { domain: dom, ip }]);
    setNewHostDomain('');
    setNewHostIp('');
  };

  const handleSave = async (applyNow) => {
    setSaving(true);
    try {
      const payload = {
        adblock_enabled: adblockEnabled,
        adblock_action: adblockAction,
        adblock_ruleset_url: adblockUrl.trim(),
        cache_algorithm: cacheAlgo,
        use_hosts: useHosts,
        default_nameserver: splitLines(defaultNsText),
        nameserver: splitLines(upstreamNsText),
        extra_fake_ip_filter: splitLines(extraFakeIpText),
        hosts,
      };
      const res = await apiRequest('/api/dns', {
        method: 'PUT',
        body: { dns: payload, apply: applyNow },
        onUnauthorized,
      });
      const elapsed = formatDuration(res.data.elapsed_ms);
      onLog(
        applyNow ? `应用 DNS 与去广告配置（用时 ${elapsed}）` : '保存 DNS 与去广告配置',
        res.data.output || res.data.error || '完成',
        res.ok
      );
      if (res.ok) {
        message.success(applyNow ? `DNS 与去广告配置已生效（用时 ${elapsed}）` : '已保存到 SQLite');
        if (applyNow && onApplied) await onApplied();
      } else if (res.data.saved) {
        message.warning('已保存到 SQLite，但热重载未成功，请查看执行日志');
      } else {
        message.error(res.data.error || '保存失败');
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleDnsTest = async (customDom) => {
    const dom = (customDom ?? testDomain).trim();
    if (!dom) {
      message.warning('请输入测试域名');
      return;
    }
    setTestDomain(dom);
    setTesting(true);
    try {
      const res = await apiRequest('/api/dns/test', {
        method: 'POST',
        body: { domain: dom },
        onUnauthorized,
      });
      setTestResult(res.data);
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setTesting(false);
    }
  };

  const hostColumns = [
    { title: '内网域名', dataIndex: 'domain', key: 'domain', render: (d) => <Text code>{d}</Text> },
    { title: '解析目标 IP', dataIndex: 'ip', key: 'ip', render: (ip) => <Tag color="blue">{ip}</Tag> },
    {
      title: '操作',
      key: 'action',
      width: 80,
      render: (_, rec) => (
        <Button
          size="small"
          type="text"
          danger
          icon={<DeleteOutlined />}
          onClick={() => setHosts(hosts.filter((h) => h.domain !== rec.domain))}
        />
      ),
    },
  ];

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card
        size="small"
        title={
          <Space>
            <ThunderboltOutlined />
            <span>本地 DNS 实时解析与耗时诊断（@127.0.0.1:53）</span>
          </Space>
        }
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <Space.Compact style={{ width: '100%' }}>
            <Input
              value={testDomain}
              onChange={(e) => setTestDomain(e.target.value)}
              onPressEnter={() => handleDnsTest()}
              placeholder="输入域名测速，如 qq.com / github.com / nas.lan"
            />
            <Button type="primary" loading={testing} onClick={() => handleDnsTest()}>
              测试解析
            </Button>
          </Space.Compact>
          <Space wrap size={6}>
            <Text type="secondary" style={{ fontSize: 12 }}>快速测试：</Text>
            {['qq.com', 'bilibili.com', 'github.com', 'openai.com'].map((d) => (
              <Tag key={d} style={{ cursor: 'pointer' }} onClick={() => handleDnsTest(d)}>
                {d}
              </Tag>
            ))}
          </Space>
          {testResult && (
            <Alert
              type={testResult.ok ? 'success' : 'error'}
              showIcon
              message={
                <Space wrap>
                  <span>域名 <Text code>{testResult.domain}</Text></span>
                  <Tag icon={<ClockCircleOutlined />} color={testResult.elapsed_ms < 100 ? 'green' : 'orange'}>
                    {formatDuration(testResult.elapsed_ms)}
                  </Tag>
                  {testResult.is_fake_ip ? (
                    <Tag color="purple">Fake-IP 模式（代理域名由远端节点无污染解析）</Tag>
                  ) : testResult.ok ? (
                    <Tag color="green">真实 IP（直连/Hosts 解析）</Tag>
                  ) : null}
                </Space>
              }
              description={
                testResult.ok
                  ? `解析结果：${(testResult.answers || []).join(', ')}`
                  : testResult.error
              }
            />
          )}
        </Space>
      </Card>

      <Card
        title={
          <Space>
            <SafetyOutlined />
            <span>广告拦截与 DNS 查询优化（mihomo 原生高性能引擎）</span>
          </Space>
        }
        extra={
          <Space wrap>
            <Button icon={<SaveOutlined />} loading={saving} onClick={() => handleSave(false)}>
              仅保存
            </Button>
            <Button type="primary" icon={<CloudSyncOutlined />} loading={saving} onClick={() => handleSave(true)}>
              保存并应用到 mihomo
            </Button>
          </Space>
        }
      >
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            message="广告拦截采用 mihomo 原生 .mrs 二进制规则集，国内外广告通杀且仅占几 MB 内存；规则排在「自定义例外规则」之后，如需放行某域名直接在「规则与预览」添加 DIRECT 即可覆盖拦截。"
          />

          <Row gutter={[16, 16]}>
            <Col xs={24} md={6}>
              <Text type="secondary">启用全屋广告拦截</Text>
              <div style={{ marginTop: 8 }}>
                <Switch checked={adblockEnabled} onChange={setAdblockEnabled} checkedChildren="已开启" unCheckedChildren="已关闭" />
              </div>
            </Col>
            <Col xs={24} md={8}>
              <Text type="secondary">广告拦截动作</Text>
              <Select
                style={{ width: '100%', marginTop: 6 }}
                value={adblockAction}
                onChange={setAdblockAction}
                disabled={!adblockEnabled}
                options={[
                  { value: 'REJECT', label: 'REJECT（快速拒连，网页加载更快，推荐）' },
                  { value: 'REJECT-DROP', label: 'REJECT-DROP（静默丢包，防 App 频繁重试）' },
                ]}
              />
            </Col>
            <Col xs={24} md={10}>
              <Text type="secondary">DNS 缓存算法</Text>
              <Select
                style={{ width: '100%', marginTop: 6 }}
                value={cacheAlgo}
                onChange={setCacheAlgo}
                options={[
                  { value: 'arc', label: 'ARC（自适应替换缓存，命中率更高，推荐）' },
                  { value: 'lru', label: 'LRU（传统最近最少使用）' },
                ]}
              />
            </Col>
          </Row>

          {adblockEnabled && (
            <div>
              <Text type="secondary">去广告规则集 URL（留空默认使用 MetaCubeX category-ads-all.mrs）</Text>
              <Input
                style={{ marginTop: 6 }}
                value={adblockUrl}
                onChange={(e) => setAdblockUrl(e.target.value)}
                placeholder="留空默认使用 ${RULESET_BASE}/geosite/category-ads-all.mrs"
                allowClear
              />
              <Space wrap size={6} style={{ marginTop: 6 }}>
                <Text type="secondary" style={{ fontSize: 12 }}>快捷预设：</Text>
                {ADBLOCK_PRESETS.map((p) => (
                  <Button key={p.label} size="small" onClick={() => setAdblockUrl(p.url)}>
                    {p.label}
                  </Button>
                ))}
              </Space>
            </div>
          )}

          <Divider style={{ margin: '4px 0' }} />

          <Row gutter={[16, 16]}>
            <Col xs={24} md={12}>
              <Text strong>国内加密上游 DNS（nameserver，每行一条，支持 DoH / DoT / DoQ）</Text>
              <TextArea
                style={{ marginTop: 6, fontFamily: 'ui-monospace, monospace' }}
                rows={4}
                value={upstreamNsText}
                onChange={(e) => setUpstreamNsText(e.target.value)}
              />
              <Space wrap size={6} style={{ marginTop: 6 }}>
                {UPSTREAM_PRESETS.map((p) => (
                  <Button key={p.label} size="small" onClick={() => setUpstreamNsText(p.list.join('\n'))}>
                    {p.label}
                  </Button>
                ))}
              </Space>
            </Col>
            <Col xs={24} md={12}>
              <Text strong>引导 DNS（default-nameserver，用于解析 DoH 域名，必须填纯 IP）</Text>
              <TextArea
                style={{ marginTop: 6, fontFamily: 'ui-monospace, monospace' }}
                rows={4}
                value={defaultNsText}
                onChange={(e) => setDefaultNsText(e.target.value)}
              />
              <Text type="secondary" style={{ fontSize: 12 }}>
                严禁填写 127.0.0.1，推荐 223.5.5.5（阿里）与 119.29.29.29（腾讯）。
              </Text>
            </Col>
          </Row>

          <div>
            <Text strong>额外 Fake-IP 排除白名单（extra fake-ip-filter，每行一条，可选）</Text>
            <TextArea
              style={{ marginTop: 6, fontFamily: 'ui-monospace, monospace' }}
              rows={3}
              value={extraFakeIpText}
              onChange={(e) => setExtraFakeIpText(e.target.value)}
              placeholder="例如遇到特定网银/游戏联机/内网域名需要返回真实 IP 时填写：&#10;+.nintendo.net&#10;+.playstation.net"
            />
          </div>

          <Divider style={{ margin: '4px 0' }} />

          <div>
            <Space style={{ marginBottom: 10 }}>
              <Text strong>内网静态域名解析 (Hosts)</Text>
              <Switch size="small" checked={useHosts} onChange={setUseHosts} checkedChildren="启用" unCheckedChildren="关闭" />
            </Space>
            <Row gutter={8} style={{ marginBottom: 10 }}>
              <Col xs={24} sm={10}>
                <Input
                  value={newHostDomain}
                  onChange={(e) => setNewHostDomain(e.target.value)}
                  placeholder="内网域名，如 nas.lan 或 router.lan"
                />
              </Col>
              <Col xs={16} sm={10}>
                <Input
                  value={newHostIp}
                  onChange={(e) => setNewHostIp(e.target.value)}
                  onPressEnter={handleAddHost}
                  placeholder="内网 IP，如 192.168.8.10"
                />
              </Col>
              <Col xs={8} sm={4}>
                <Button block icon={<PlusOutlined />} onClick={handleAddHost}>
                  添加
                </Button>
              </Col>
            </Row>
            <Table
              rowKey="domain"
              size="small"
              columns={hostColumns}
              dataSource={hosts}
              pagination={false}
              locale={{ emptyText: '暂无自定义内网 Hosts 映射' }}
            />
          </div>
        </Space>
      </Card>
    </Space>
  );
}
