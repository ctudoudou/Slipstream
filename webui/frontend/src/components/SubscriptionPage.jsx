import React, { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Col,
  Descriptions,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Progress,
  Row,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import {
  CheckCircleOutlined,
  ClockCircleOutlined,
  CloseCircleOutlined,
  CloudSyncOutlined,
  DeleteOutlined,
  EditOutlined,
  PlusOutlined,
  SaveOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { apiRequest, formatBytes, formatDuration } from '../api';

const { Text } = Typography;

function TestResultCard({ title, result }) {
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
        <Space wrap>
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
    >
      {!result.ok ? (
        <Alert type="error" showIcon message="订阅测试未通过" description={result.error || '未知错误'} />
      ) : (
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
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

export default function SubscriptionPage({ subscriptions = [], config, onSaved, onLog, onUnauthorized }) {
  const [globalForm] = Form.useForm();
  const [modalForm] = Form.useForm();

  const [modalOpen, setModalOpen] = useState(false);
  const [editingSub, setEditingSub] = useState(null);
  const [modalSaving, setModalSaving] = useState(false);
  const [modalTesting, setModalTesting] = useState(false);
  const [modalTestRes, setModalTestRes] = useState(null);

  const [rowTestingId, setRowTestingId] = useState(null);
  const [lastTestCard, setLastTestCard] = useState(null);
  const [applying, setApplying] = useState(false);
  const [globalSaving, setGlobalSaving] = useState(false);

  useEffect(() => {
    if (config) {
      globalForm.setFieldsValue({
        RULESET_BASE: config.RULESET_BASE || '',
        SUB_FETCH_PROXY: config.SUB_FETCH_PROXY || '',
        IPV6_ENABLE: config.IPV6_ENABLE === 'true',
      });
    }
  }, [config, globalForm]);

  const openCreateModal = () => {
    setEditingSub(null);
    setModalTestRes(null);
    modalForm.setFieldsValue({
      name: '',
      url: '',
      priority: (subscriptions.length + 1) * 10,
      fetch_mode: 'auto',
      fetch_proxy: '',
      enabled: true,
    });
    setModalOpen(true);
  };

  const openEditModal = (rec) => {
    setEditingSub(rec);
    setModalTestRes(null);
    modalForm.setFieldsValue({
      name: rec.name,
      url: rec.url,
      priority: rec.priority,
      fetch_mode: rec.fetch_mode || 'auto',
      fetch_proxy: rec.fetch_proxy || '',
      enabled: rec.enabled,
    });
    setModalOpen(true);
  };

  const handleModalTest = async () => {
    const vals = modalForm.getFieldsValue();
    const url = (vals.url || '').trim();
    if (!url) {
      message.warning('请先填写订阅链接');
      return;
    }
    setModalTesting(true);
    try {
      const res = await apiRequest('/api/actions/test-subscription', {
        method: 'POST',
        body: {
          url,
          fetch_mode: vals.fetch_mode || 'auto',
          fetch_proxy: (vals.fetch_proxy || '').trim(),
        },
        onUnauthorized,
      });
      setModalTestRes(res.data);
      if (res.data.ok) {
        message.success(`测试通过：${res.data.node_count} 个节点（用时 ${formatDuration(res.data.elapsed_ms)}）`);
      } else {
        message.error(res.data.error || '订阅测试失败');
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setModalTesting(false);
    }
  };

  const handleModalOk = async () => {
    try {
      const vals = await modalForm.validateFields();
      setModalSaving(true);
      const body = {
        name: vals.name.trim(),
        url: vals.url.trim(),
        priority: Number(vals.priority ?? 100),
        fetch_mode: vals.fetch_mode || 'auto',
        fetch_proxy: (vals.fetch_proxy || '').trim(),
        enabled: !!vals.enabled,
      };
      const path = editingSub ? `/api/subscriptions/${editingSub.id}` : '/api/subscriptions';
      const method = editingSub ? 'PUT' : 'POST';
      const res = await apiRequest(path, { method, body, onUnauthorized });
      if (res.ok) {
        message.success(editingSub ? '机场信息已更新到 SQLite' : '已添加机场到 SQLite');
        setModalOpen(false);
        await onSaved();
      } else {
        message.error(res.data.error || '保存失败');
      }
    } catch (err) {
      if (err?.errorFields) return;
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setModalSaving(false);
    }
  };

  const handleToggleEnabled = async (rec, checked) => {
    try {
      const res = await apiRequest(`/api/subscriptions/${rec.id}`, {
        method: 'PUT',
        body: { enabled: checked },
        onUnauthorized,
      });
      if (res.ok) {
        message.success(`${rec.name} 已${checked ? '启用' : '停用'}`);
        await onSaved();
      } else {
        message.error(res.data.error || '更新失败');
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    }
  };

  const handleDelete = async (rec) => {
    try {
      const res = await apiRequest(`/api/subscriptions/${rec.id}`, {
        method: 'DELETE',
        onUnauthorized,
      });
      if (res.ok) {
        message.success(`已删除机场：${rec.name}`);
        await onSaved();
      } else {
        message.error(res.data.error || '删除失败');
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    }
  };

  const handleRowTest = async (rec) => {
    setRowTestingId(rec.id);
    try {
      const res = await apiRequest(`/api/subscriptions/${rec.id}/test`, {
        method: 'POST',
        body: {},
        onUnauthorized,
      });
      setLastTestCard({ title: rec.name, result: res.data });
      if (res.data.ok) {
        message.success(`${rec.name} 测试通过：${res.data.node_count} 节点（${formatDuration(res.data.elapsed_ms)}）`);
      } else {
        message.error(`${rec.name} 测试失败：${res.data.error || '未知错误'}`);
      }
      await onSaved();
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setRowTestingId(null);
    }
  };

  const handleApplyAll = async () => {
    setApplying(true);
    try {
      const res = await apiRequest('/api/actions/update', {
        method: 'POST',
        body: {},
        onUnauthorized,
      });
      const elapsed = formatDuration(res.data.elapsed_ms);
      onLog(`应用多机场配置并热重载（用时 ${elapsed}）`, res.data.output || res.data.error || '完成', res.ok);
      if (res.ok) {
        message.success(`所有启用机场已生效（用时 ${elapsed}）`);
        await onSaved();
      } else {
        message.error('应用配置失败，已保留现网原配置，请查看执行日志');
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setApplying(false);
    }
  };

  const handleSaveGlobal = async () => {
    try {
      const vals = await globalForm.validateFields();
      setGlobalSaving(true);
      const res = await apiRequest('/api/config', {
        method: 'PUT',
        body: {
          config: {
            RULESET_BASE: (vals.RULESET_BASE || '').trim(),
            SUB_FETCH_PROXY: (vals.SUB_FETCH_PROXY || '').trim(),
            IPV6_ENABLE: vals.IPV6_ENABLE ? 'true' : 'false',
          },
          apply: false,
        },
        onUnauthorized,
      });
      if (res.ok) {
        message.success('全局下载与网络设置已保存');
        await onSaved();
      } else {
        message.error(res.data.error || '保存失败');
      }
    } catch (err) {
      if (err?.errorFields) return;
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setGlobalSaving(false);
    }
  };

  const columns = [
    {
      title: '优先级',
      dataIndex: 'priority',
      key: 'priority',
      width: 78,
      render: (p) => <Tag>{p}</Tag>,
    },
    {
      title: '机场名称',
      dataIndex: 'name',
      key: 'name',
      width: 150,
      render: (name, rec) => (
        <Space direction="vertical" size={0}>
          <Text strong>{name}</Text>
          <Text type="secondary" style={{ fontSize: 11 }}>{rec.slug}</Text>
        </Space>
      ),
    },
    {
      title: '订阅链接',
      dataIndex: 'url',
      key: 'url',
      ellipsis: true,
      render: (u) => (
        <Tooltip title={u}>
          <Text code style={{ fontSize: 12 }}>{u}</Text>
        </Tooltip>
      ),
    },
    {
      title: '最近测速',
      key: 'test',
      width: 170,
      render: (_, rec) => {
        if (rec.last_test_ok === null || rec.last_test_ok === undefined) {
          return <Text type="secondary">未测试</Text>;
        }
        return rec.last_test_ok ? (
          <Space size={4} wrap>
            <Tag color="success">{rec.last_node_count} 节点</Tag>
            <Tag color="blue">{formatDuration(rec.last_test_ms)}</Tag>
          </Space>
        ) : (
          <Tag color="error">失败 ({formatDuration(rec.last_test_ms)})</Tag>
        );
      },
    },
    {
      title: '启用',
      dataIndex: 'enabled',
      key: 'enabled',
      width: 76,
      render: (en, rec) => (
        <Switch size="small" checked={en} onChange={(checked) => handleToggleEnabled(rec, checked)} />
      ),
    },
    {
      title: '操作',
      key: 'action',
      width: 180,
      render: (_, rec) => (
        <Space size={4}>
          <Button
            size="small"
            icon={<ThunderboltOutlined />}
            loading={rowTestingId === rec.id}
            onClick={() => handleRowTest(rec)}
          >
            测试
          </Button>
          <Button size="small" icon={<EditOutlined />} onClick={() => openEditModal(rec)} />
          <Popconfirm title={`确认删除机场「${rec.name}」？`} onConfirm={() => handleDelete(rec)}>
            <Button size="small" danger icon={<DeleteOutlined />} />
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card
        title="多机场订阅管理（SQLite 持久化）"
        extra={
          <Space wrap>
            <Button icon={<PlusOutlined />} onClick={openCreateModal}>
              添加机场
            </Button>
            <Button type="primary" icon={<CloudSyncOutlined />} loading={applying} onClick={handleApplyAll}>
              应用到 mihomo（预检 + 热重载）
            </Button>
          </Space>
        }
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 14 }}
          message="支持添加任意数量机场：每个启用的机场都会自动生成独立策略组（Auto-机场名），并汇入 Proxy / Manual / AI 组；添加或修改后直接存入 SQLite，点击右上角「应用到 mihomo」即可生效。"
        />

        <Table
          rowKey="id"
          size="middle"
          columns={columns}
          dataSource={subscriptions}
          pagination={false}
          locale={{ emptyText: '暂无机场，请点击右上角「添加机场」' }}
        />

        {lastTestCard && (
          <div style={{ marginTop: 14 }}>
            <TestResultCard title={lastTestCard.title} result={lastTestCard.result} />
          </div>
        )}
      </Card>

      <Card title="全局规则集与网络设置" size="small">
        <Form form={globalForm} layout="vertical">
          <Row gutter={16}>
            <Col xs={24} md={12}>
              <Form.Item label="规则集下载前缀 (RULESET_BASE)" name="RULESET_BASE">
                <Input placeholder="https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo" />
              </Form.Item>
            </Col>
            <Col xs={24} md={8}>
              <Form.Item label="默认外部拉取代理 (SUB_FETCH_PROXY，可选)" name="SUB_FETCH_PROXY">
                <Input placeholder="http://192.168.8.10:7890" allowClear />
              </Form.Item>
            </Col>
            <Col xs={24} md={4}>
              <Form.Item label="IPv6 代理" name="IPV6_ENABLE" valuePropName="checked">
                <Switch checkedChildren="开启" unCheckedChildren="关闭" />
              </Form.Item>
            </Col>
          </Row>
          <Button icon={<SaveOutlined />} loading={globalSaving} onClick={handleSaveGlobal}>
            保存全局设置
          </Button>
        </Form>
      </Card>

      <Modal
        title={editingSub ? `编辑机场：${editingSub.name}` : '添加机场订阅'}
        open={modalOpen}
        onCancel={() => setModalOpen(false)}
        onOk={handleModalOk}
        confirmLoading={modalSaving}
        okText="保存到 SQLite"
        width={640}
      >
        <Form form={modalForm} layout="vertical">
          <Row gutter={12}>
            <Col span={14}>
              <Form.Item
                label="机场名称"
                name="name"
                rules={[{ required: true, message: '请输入机场名称，如 主力机场 / 日本专线' }]}
              >
                <Input placeholder="例如：主力机场 / 备用机场A" />
              </Form.Item>
            </Col>
            <Col span={6}>
              <Form.Item label="优先级（越小越前）" name="priority">
                <InputNumber min={1} max={999} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col span={4}>
              <Form.Item label="启用" name="enabled" valuePropName="checked">
                <Switch />
              </Form.Item>
            </Col>
          </Row>

          <Form.Item
            label="订阅链接 (Clash / mihomo YAML)"
            name="url"
            rules={[
              { required: true, message: '请输入订阅链接' },
              { pattern: /^https?:\/\/\S+$/, message: '必须为有效的 http(s):// 地址' },
            ]}
          >
            <Input.TextArea rows={2} placeholder="https://example.com/api/v1/client/subscribe?token=xxx&flag=clash" />
          </Form.Item>

          <Row gutter={12}>
            <Col span={12}>
              <Form.Item label="拉取模式" name="fetch_mode">
                <Select
                  options={[
                    { value: 'auto', label: 'auto（先直连，失败走代理）' },
                    { value: 'direct', label: 'direct（仅直连）' },
                    { value: 'proxy', label: 'proxy（仅经代理）' },
                  ]}
                />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item label="独立拉取代理（可选）" name="fetch_proxy">
                <Input placeholder="留空则沿用全局或本机代理" allowClear />
              </Form.Item>
            </Col>
          </Row>

          <Space style={{ marginBottom: 12 }}>
            <Button icon={<ThunderboltOutlined />} loading={modalTesting} onClick={handleModalTest}>
              保存前测试订阅内容与用时
            </Button>
          </Space>

          <TestResultCard title="当前链接" result={modalTestRes} />
        </Form>
      </Modal>
    </Space>
  );
}
