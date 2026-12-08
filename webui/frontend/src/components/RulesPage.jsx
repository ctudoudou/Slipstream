import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Col,
  Divider,
  Input,
  List,
  Row,
  Select,
  Space,
  Table,
  Tabs,
  Tag,
  Typography,
  message,
} from 'antd';
import {
  BugOutlined,
  CheckCircleOutlined,
  DeleteOutlined,
  ExperimentOutlined,
  PlusOutlined,
  SaveOutlined,
  ToolOutlined,
} from '@ant-design/icons';
import { apiRequest, formatDuration } from '../api';

const { Text } = Typography;
const { TextArea } = Input;

const RULE_TYPE_OPTIONS = [
  { value: 'DOMAIN-SUFFIX', label: 'DOMAIN-SUFFIX（域名后缀）' },
  { value: 'DOMAIN', label: 'DOMAIN（精确域名）' },
  { value: 'DOMAIN-KEYWORD', label: 'DOMAIN-KEYWORD（域名关键词）' },
  { value: 'IP-CIDR', label: 'IP-CIDR（目标 IP 段）' },
  { value: 'SRC-IP-CIDR', label: 'SRC-IP-CIDR（源设备 IP）' },
  { value: 'DOMAIN-REGEX', label: 'DOMAIN-REGEX（正则域名）' },
];

const POLICY_OPTIONS = [
  { value: 'DIRECT', label: 'DIRECT（直连）' },
  { value: 'Proxy', label: 'Proxy（走代理）' },
  { value: 'AI', label: 'AI（AI 专用策略组）' },
  { value: 'REJECT', label: 'REJECT（拦截屏蔽）' },
];

const POLICY_COLORS = {
  DIRECT: 'green',
  Proxy: 'blue',
  AI: 'purple',
  REJECT: 'red',
};

const PRESET_TEMPLATES = [
  { label: '内网 NAS 直连', line: '- DOMAIN-SUFFIX,nas.lan,DIRECT' },
  { label: '内网网段直连', line: '- IP-CIDR,192.168.1.0/24,DIRECT,no-resolve' },
  { label: '指定设备走代理', line: '- SRC-IP-CIDR,192.168.1.50/32,Proxy' },
  { label: '指定设备直连', line: '- SRC-IP-CIDR,192.168.1.60/32,DIRECT' },
  { label: 'AI 域名分流', line: '- DOMAIN-SUFFIX,openai.com,AI' },
  { label: '屏蔽广告域名', line: '- DOMAIN-SUFFIX,ads.example.com,REJECT' },
];

export default function RulesPage({ raw, savedRaw, onChangeRaw, onSaved, onLog, onUnauthorized }) {
  const [validation, setValidation] = useState(null);
  const [validating, setValidating] = useState(false);
  const [saving, setSaving] = useState(false);

  const isDirty = (raw || '') !== (savedRaw || '');

  // 快速添加规则表单状态
  const [newType, setNewType] = useState('DOMAIN-SUFFIX');
  const [newValue, setNewValue] = useState('');
  const [newPolicy, setNewPolicy] = useState('DIRECT');

  // 规则匹配预览器状态
  const [previewTarget, setPreviewTarget] = useState('');
  const [previewRes, setPreviewRes] = useState(null);
  const [previewing, setPreviewing] = useState(false);

  const runValidate = useCallback(
    async (text) => {
      setValidating(true);
      try {
        const res = await apiRequest('/api/rules/validate', {
          method: 'POST',
          body: { raw: text },
          onUnauthorized,
        });
        if (res.ok) setValidation(res.data);
      } catch (_) {
        // ignore
      } finally {
        setValidating(false);
      }
    },
    [onUnauthorized]
  );

  useEffect(() => {
    runValidate(raw || '');
  }, [raw, runValidate]);

  const appendRuleLine = (line) => {
    const base = (raw || '').trimEnd();
    const updated = base ? `${base}\n${line}\n` : `${line}\n`;
    onChangeRaw(updated);
  };

  const handleAddRule = () => {
    const v = newValue.trim();
    if (!v) {
      message.warning('请输入匹配值（如域名或 IP/CIDR）');
      return;
    }
    const extra = newType === 'IP-CIDR' ? ',no-resolve' : '';
    appendRuleLine(`- ${newType},${v},${newPolicy}${extra}`);
    setNewValue('');
    message.info('已加入待保存列表，请点击右上角「保存并快速生效」或「仅保存」');
  };

  const handleDeleteRule = (lineNumber) => {
    const lines = (raw || '').split(/\r?\n/);
    const next = lines.filter((_, idx) => idx + 1 !== lineNumber).join('\n');
    onChangeRaw(next);
  };

  const handleAutoFix = () => {
    if (!validation?.fixed_raw) return;
    onChangeRaw(validation.fixed_raw);
    message.success('已自动修复格式问题并去重，请点击保存按钮落盘');
  };

  const handlePreview = async (customTarget) => {
    const target = (customTarget ?? previewTarget).trim();
    if (!target) {
      message.warning('请输入要测试的域名或 IP');
      return;
    }
    setPreviewTarget(target);
    setPreviewing(true);
    try {
      const res = await apiRequest('/api/rules/preview', {
        method: 'POST',
        body: { target, raw },
        onUnauthorized,
      });
      setPreviewRes(res.data);
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setPreviewing(false);
    }
  };

  const handleSave = async (applyNow = true) => {
    setSaving(true);
    try {
      const res = await apiRequest('/api/config', {
        method: 'PUT',
        body: { custom_rules: raw, apply: applyNow, skip_fetch: true },
        onUnauthorized,
      });
      const elapsed = formatDuration(res.data.elapsed_ms);
      onLog(
        applyNow ? `保存自定义规则并重载（用时 ${elapsed}）` : '保存自定义规则',
        res.data.output || res.data.error || '完成',
        res.ok
      );
      if (res.ok) {
        message.success(applyNow ? `自定义规则已保存并生效（用时 ${elapsed}）` : '自定义规则已保存到磁盘');
        await onSaved();
      } else if (res.data.saved) {
        message.warning('规则已保存到 config/custom-rules.yaml，但热重载未成功，请查看执行日志');
        await onSaved();
      } else {
        message.error(res.data.error || '保存失败，请查看执行日志');
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  const columns = [
    { title: '行号', dataIndex: 'line', key: 'line', width: 64 },
    {
      title: '类型',
      dataIndex: 'type',
      key: 'type',
      width: 150,
      render: (t) => <Tag color="geekblue">{t}</Tag>,
    },
    {
      title: '匹配值',
      dataIndex: 'value',
      key: 'value',
      render: (v) => <Text code>{v || '*'}</Text>,
    },
    {
      title: '出站策略',
      dataIndex: 'policy',
      key: 'policy',
      width: 110,
      render: (p) => <Tag color={POLICY_COLORS[p] || 'default'}>{p}</Tag>,
    },
    {
      title: '附加项',
      dataIndex: 'extra',
      key: 'extra',
      width: 110,
      render: (e) => (e ? <Tag>{e}</Tag> : '-'),
    },
    {
      title: '操作',
      key: 'action',
      width: 80,
      render: (_, rec) => (
        <Button
          type="text"
          danger
          size="small"
          icon={<DeleteOutlined />}
          onClick={() => handleDeleteRule(rec.line)}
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
            <ExperimentOutlined />
            <span>简易规则命中预览</span>
          </Space>
        }
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <Space.Compact style={{ width: '100%' }}>
            <Input
              value={previewTarget}
              onChange={(e) => setPreviewTarget(e.target.value)}
              onPressEnter={() => handlePreview()}
              placeholder="输入域名或 IP 测试分流结果，例如 nas.lan / claude.ai / qq.com / 192.168.1.50"
              allowClear
            />
            <Button type="primary" loading={previewing} onClick={() => handlePreview()}>
              测试命中
            </Button>
          </Space.Compact>
          <Space wrap size={6}>
            <Text type="secondary" style={{ fontSize: 12 }}>快速示例：</Text>
            {['nas.lan', 'claude.ai', 'qq.com', 'google.com', '192.168.1.50'].map((sample) => (
              <Tag key={sample} style={{ cursor: 'pointer' }} onClick={() => handlePreview(sample)}>
                {sample}
              </Tag>
            ))}
          </Space>
          {previewRes && previewRes.ok && (
            <Alert
              type="info"
              showIcon
              message={
                <Space wrap>
                  <span>目标 <Text code>{previewRes.target}</Text></span>
                  <span>→ 策略</span>
                  <Tag color={POLICY_COLORS[previewRes.policy] || 'blue'}>{previewRes.policy}</Tag>
                  <Tag color={previewRes.source === 'custom' ? 'gold' : 'default'}>
                    {previewRes.source === 'custom' ? '自定义规则' : '内置规则'}
                  </Tag>
                  <Text code>{previewRes.matched_rule}</Text>
                </Space>
              }
              description={previewRes.explanation}
            />
          )}
        </Space>
      </Card>

      <Card
        title={
          <Space>
            <span>自定义规则配置、体检与修复</span>
            {isDirty && <Tag color="orange">有未保存更改</Tag>}
          </Space>
        }
        extra={
          <Space wrap>
            <Button icon={<BugOutlined />} loading={validating} onClick={() => runValidate(raw)}>
              重新体检
            </Button>
            {validation && validation.issue_count > 0 && (
              <Button icon={<ToolOutlined />} type="dashed" onClick={handleAutoFix}>
                一键修复 ({validation.issue_count})
              </Button>
            )}
            {isDirty && (
              <Button onClick={() => onChangeRaw(savedRaw || '')}>
                撤销更改
              </Button>
            )}
            <Button loading={saving} onClick={() => handleSave(false)}>
              仅保存
            </Button>
            <Button type="primary" icon={<SaveOutlined />} loading={saving} onClick={() => handleSave(true)}>
              保存并快速生效
            </Button>
          </Space>
        }
      >
        {validation && validation.issue_count > 0 ? (
          <Alert
            type={validation.error_count > 0 ? 'error' : 'warning'}
            showIcon
            style={{ marginBottom: 16 }}
            message={`规则体检发现 ${validation.error_count} 个错误、${validation.warning_count} 个可优化项`}
            description={
              <List
                size="small"
                dataSource={validation.issues}
                renderItem={(item) => (
                  <List.Item style={{ padding: '4px 0' }}>
                    <Space wrap>
                      <Tag color={item.severity === 'error' ? 'red' : item.severity === 'warning' ? 'orange' : 'blue'}>
                        第 {item.line} 行
                      </Tag>
                      <span>{item.message}</span>
                      <Text type="secondary" code>{item.original}</Text>
                    </Space>
                  </List.Item>
                )}
              />
            }
          />
        ) : validation ? (
          <Alert
            type="success"
            showIcon
            icon={<CheckCircleOutlined />}
            style={{ marginBottom: 16 }}
            message={`规则格式完全正常（当前共 ${(validation.parsed_rules || []).length} 条生效自定义规则）`}
          />
        ) : null}

        <Tabs
          items={[
            {
              key: 'visual',
              label: (
                <Space>
                  <span>可视化编辑</span>
                  <Badge count={(validation?.parsed_rules || []).length} showZero color="#1677ff" />
                </Space>
              ),
              children: (
                <Space direction="vertical" size={12} style={{ width: '100%' }}>
                  <Row gutter={[8, 8]}>
                    <Col xs={24} sm={7}>
                      <Select
                        style={{ width: '100%' }}
                        value={newType}
                        onChange={setNewType}
                        options={RULE_TYPE_OPTIONS}
                      />
                    </Col>
                    <Col xs={24} sm={9}>
                      <Input
                        value={newValue}
                        onChange={(e) => setNewValue(e.target.value)}
                        onPressEnter={handleAddRule}
                        placeholder="如 nas.lan 或 192.168.1.50/32"
                      />
                    </Col>
                    <Col xs={16} sm={5}>
                      <Select
                        style={{ width: '100%' }}
                        value={newPolicy}
                        onChange={setNewPolicy}
                        options={POLICY_OPTIONS}
                      />
                    </Col>
                    <Col xs={8} sm={3}>
                      <Button type="primary" block icon={<PlusOutlined />} onClick={handleAddRule}>
                        添加
                      </Button>
                    </Col>
                  </Row>

                  <Space wrap size={6}>
                    <Text type="secondary" style={{ fontSize: 12 }}>常用模板一键添加：</Text>
                    {PRESET_TEMPLATES.map((tpl) => (
                      <Button key={tpl.label} size="small" onClick={() => appendRuleLine(tpl.line)}>
                        + {tpl.label}
                      </Button>
                    ))}
                  </Space>

                  <Divider style={{ margin: '8px 0' }} />

                  <Table
                    size="small"
                    rowKey={(r) => `${r.line}-${r.canonical}`}
                    columns={columns}
                    dataSource={validation?.parsed_rules || []}
                    pagination={false}
                    locale={{ emptyText: '暂无自定义规则，可在上方快速添加或点击常用模板' }}
                  />
                </Space>
              ),
            },
            {
              key: 'raw',
              label: 'YAML 源码编辑',
              children: (
                <TextArea
                  value={raw}
                  onChange={(e) => onChangeRaw(e.target.value)}
                  onBlur={() => runValidate(raw)}
                  rows={14}
                  style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 13 }}
                  placeholder="# 每行一条以 - 开头，例如：\n- DOMAIN-SUFFIX,nas.lan,DIRECT"
                />
              ),
            },
          ]}
        />
      </Card>
    </Space>
  );
}
