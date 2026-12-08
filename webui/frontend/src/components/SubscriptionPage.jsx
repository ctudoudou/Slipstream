import React, { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Col,
  Descriptions,
  Form,
  Input,
  Progress,
  Row,
  Select,
  Space,
  Switch,
  Tag,
  Typography,
  message,
} from 'antd';
import {
  ApiOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  CloseCircleOutlined,
  SaveOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { apiRequest, formatBytes, formatDuration } from '../api';

const { Text } = Typography;

function SubscriptionTestResult({ title, result }) {
  if (!result) return null;

  const ui = result.userinfo;
  let usedPct = null;
  let usedText = '';
  let expireText = '';
  if (ui && ui.total > 0) {
    const used = (ui.upload || 0) + (ui.download || 0);
    usedPct = Math.min(100, Math.round((used / ui.total) * 100));
    usedText = `${formatBytes(used)} / ${formatBytes(ui.total)}`;
  }
  if (ui && ui.expire) {
    expireText = new Date(ui.expire * 1000).toLocaleDateString('zh-CN');
  }

  return (
    <Card
      size="small"
      title={
        <Space>
          {result.ok ? (
            <CheckCircleOutlined style={{ color: '#52c41a' }} />
          ) : (
            <CloseCircleOutlined style={{ color: '#ff4d4f' }} />
          )}
          <span>{title}测试结果</span>
          <Tag icon={<ClockCircleOutlined />} color={result.elapsed_ms < 2000 ? 'green' : 'orange'}>
            用时 {formatDuration(result.elapsed_ms)}
          </Tag>
          {result.via && <Tag color="blue">通道: {result.via}</Tag>}
          {result.http_code && <Tag>HTTP {result.http_code}</Tag>}
        </Space>
      }
      style={{ marginTop: 12 }}
    >
      {!result.ok ? (
        <Alert type="error" showIcon message="订阅测试未通过" description={result.error || '未知错误'} />
      ) : (
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Descriptions size="small" bordered column={{ xs: 1, sm: 3 }}>
            <Descriptions.Item label="解析节点数">
              <Text strong>{result.node_count}</Text> 个
            </Descriptions.Item>
            <Descriptions.Item label="订阅体积">{formatBytes(result.size_bytes)}</Descriptions.Item>
            <Descriptions.Item label="协议分布">
              <Space wrap size={4}>
                {Object.entries(result.node_types || {}).map(([proto, count]) => (
                  <Tag key={proto} color="geekblue">
                    {proto}: {count}
                  </Tag>
                ))}
              </Space>
            </Descriptions.Item>
            {usedPct !== null && (
              <Descriptions.Item label="订阅流量" span={2}>
                <Space direction="vertical" size={2} style={{ width: '100%' }}>
                  <Progress percent={usedPct} size="small" status={usedPct > 90 ? 'exception' : 'active'} />
                  <Text type="secondary" style={{ fontSize: 12 }}>{usedText}</Text>
                </Space>
              </Descriptions.Item>
            )}
            {expireText && <Descriptions.Item label="到期时间">{expireText}</Descriptions.Item>}
          </Descriptions>

          {(result.sample_nodes || []).length > 0 && (
            <div>
              <Text type="secondary" style={{ fontSize: 12 }}>
                节点示例（前 {result.sample_nodes.length} 个）：
              </Text>
              <div style={{ marginTop: 6 }}>
                <Space wrap size={[6, 6]}>
                  {result.sample_nodes.map((n, i) => (
                    <Tag key={i}>{n}</Tag>
                  ))}
                </Space>
              </div>
            </div>
          )}
        </Space>
      )}
    </Card>
  );
}

export default function SubscriptionPage({ config, onSaved, onLog, onUnauthorized }) {
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState('');
  const [primaryResult, setPrimaryResult] = useState(null);
  const [backupResult, setBackupResult] = useState(null);

  useEffect(() => {
    if (config) {
      form.setFieldsValue({
        SUB_URL_PRIMARY: config.SUB_URL_PRIMARY || '',
        SUB_URL_BACKUP: config.SUB_URL_BACKUP || '',
        SUB_FETCH_MODE: config.SUB_FETCH_MODE || 'auto',
        SUB_FETCH_PROXY: config.SUB_FETCH_PROXY || '',
        RULESET_BASE: config.RULESET_BASE || '',
        IPV6_ENABLE: config.IPV6_ENABLE === 'true',
      });
    }
  }, [config, form]);

  const handleTest = async (which) => {
    const vals = form.getFieldsValue();
    const url = (which === 'primary' ? vals.SUB_URL_PRIMARY : vals.SUB_URL_BACKUP || '').trim();
    if (!url) {
      message.warning(`请先填写${which === 'primary' ? '主' : '备用'}订阅链接`);
      return;
    }
    setTesting(which);
    try {
      const res = await apiRequest('/api/actions/test-subscription', {
        method: 'POST',
        body: {
          url,
          fetch_mode: vals.SUB_FETCH_MODE,
          fetch_proxy: vals.SUB_FETCH_PROXY,
        },
        onUnauthorized,
      });
      if (which === 'primary') setPrimaryResult(res.data);
      else setBackupResult(res.data);

      if (res.data.ok) {
        message.success(`测试通过：解析到 ${res.data.node_count} 个节点（用时 ${formatDuration(res.data.elapsed_ms)}）`);
      } else {
        message.error(res.data.error || '订阅测试失败');
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setTesting('');
    }
  };

  const handleSave = async (applyNow) => {
    try {
      const vals = await form.validateFields();
      setSaving(true);
      const payload = {
        SUB_URL_PRIMARY: (vals.SUB_URL_PRIMARY || '').trim(),
        SUB_URL_BACKUP: (vals.SUB_URL_BACKUP || '').trim(),
        SUB_FETCH_MODE: vals.SUB_FETCH_MODE,
        SUB_FETCH_PROXY: (vals.SUB_FETCH_PROXY || '').trim(),
        RULESET_BASE: (vals.RULESET_BASE || '').trim(),
        IPV6_ENABLE: vals.IPV6_ENABLE ? 'true' : 'false',
      };
      const res = await apiRequest('/api/config', {
        method: 'PUT',
        body: { config: payload, apply: applyNow, skip_fetch: false },
        onUnauthorized,
      });
      const elapsed = formatDuration(res.data.elapsed_ms);
      onLog(
        applyNow ? `保存订阅并热重载（用时 ${elapsed}）` : '保存订阅配置',
        res.data.output || res.data.error || '完成',
        res.ok
      );
      if (res.ok) {
        message.success(applyNow ? `配置已保存并生效（用时 ${elapsed}）` : '已保存到 .env');
        await onSaved();
      } else if (res.data.saved) {
        message.warning('机场订阅已保存到 .env，但应用热重载未成功，请查看执行日志');
        await onSaved();
      } else {
        message.error(res.data.error || '保存失败，请查看执行日志');
      }
    } catch (err) {
      if (err?.errorFields) return;
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card title="机场订阅配置与内容测试">
      <Form form={form} layout="vertical">
        <Form.Item
          label="主机场订阅链接 (SUB_URL_PRIMARY)"
          name="SUB_URL_PRIMARY"
          extra="支持 Clash / mihomo YAML 订阅。建议先点击右侧「测试主订阅」验证连通性、耗时与节点数量。"
        >
          <Space.Compact style={{ width: '100%' }}>
            <Input placeholder="https://example.com/sub/primary" allowClear />
            <Button
              icon={<ThunderboltOutlined />}
              loading={testing === 'primary'}
              onClick={() => handleTest('primary')}
            >
              测试主订阅
            </Button>
          </Space.Compact>
        </Form.Item>

        <SubscriptionTestResult title="主订阅" result={primaryResult} />

        <Form.Item
          label="备用机场订阅链接 (SUB_URL_BACKUP，可选)"
          name="SUB_URL_BACKUP"
          style={{ marginTop: 16 }}
          extra="配置后自动生成 Auto-Backup 策略组，主订阅故障达阈值时自动切换。"
        >
          <Space.Compact style={{ width: '100%' }}>
            <Input placeholder="留空则仅使用主订阅" allowClear />
            <Button
              icon={<ApiOutlined />}
              loading={testing === 'backup'}
              onClick={() => handleTest('backup')}
            >
              测试备用订阅
            </Button>
          </Space.Compact>
        </Form.Item>

        <SubscriptionTestResult title="备用订阅" result={backupResult} />

        <Row gutter={16} style={{ marginTop: 16 }}>
          <Col xs={24} md={12}>
            <Form.Item label="拉取模式 (SUB_FETCH_MODE)" name="SUB_FETCH_MODE">
              <Select
                options={[
                  { value: 'auto', label: 'auto（先直连，失败自动走代理）' },
                  { value: 'direct', label: 'direct（仅直连）' },
                  { value: 'proxy', label: 'proxy（仅经代理拉取）' },
                ]}
              />
            </Form.Item>
          </Col>
          <Col xs={24} md={12}>
            <Form.Item label="外部拉取代理 (SUB_FETCH_PROXY，可选)" name="SUB_FETCH_PROXY">
              <Input placeholder="例如 http://192.168.1.10:7890，留空则自动使用本机代理" allowClear />
            </Form.Item>
          </Col>
        </Row>

        <Row gutter={16}>
          <Col xs={24} md={18}>
            <Form.Item label="规则集下载前缀 (RULESET_BASE)" name="RULESET_BASE">
              <Input placeholder="https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo" />
            </Form.Item>
          </Col>
          <Col xs={24} md={6}>
            <Form.Item label="启用 IPv6 代理" name="IPV6_ENABLE" valuePropName="checked">
              <Switch checkedChildren="开启" unCheckedChildren="关闭" />
            </Form.Item>
          </Col>
        </Row>

        <Space wrap>
          <Button type="primary" icon={<SaveOutlined />} loading={saving} onClick={() => handleSave(true)}>
            保存并生效（预检 + 热重载）
          </Button>
          <Button loading={saving} onClick={() => handleSave(false)}>
            仅保存到 .env
          </Button>
        </Space>
      </Form>
    </Card>
  );
}
