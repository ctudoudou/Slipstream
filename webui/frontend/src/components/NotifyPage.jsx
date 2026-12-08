import React, { useEffect, useState } from 'react';
import { Button, Card, Col, Form, Input, InputNumber, Row, Select, Space, Switch, message } from 'antd';
import { BellOutlined, SaveOutlined } from '@ant-design/icons';
import { apiRequest, formatDuration } from '../api';

export default function NotifyPage({ config, onSaved, onLog, onUnauthorized }) {
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const notifyType = Form.useWatch('NOTIFY_TYPE', form) || 'none';

  useEffect(() => {
    if (config) {
      form.setFieldsValue({
        NOTIFY_TYPE: config.NOTIFY_TYPE || 'none',
        HEALTH_FAIL_THRESHOLD: Number(config.HEALTH_FAIL_THRESHOLD || 3),
        HEALTH_RESTART_COOLDOWN: Number(config.HEALTH_RESTART_COOLDOWN || 600),
        BARK_URL: config.BARK_URL || '',
        WEBHOOK_URL: config.WEBHOOK_URL || '',
        TG_BOT_TOKEN: config.TG_BOT_TOKEN || '',
        TG_CHAT_ID: config.TG_CHAT_ID || '',
        UPDATE_CHECK_REPO: config.UPDATE_CHECK_REPO || 'ctudoudou/Slipstream',
        GITHUB_TOKEN: config.GITHUB_TOKEN || '',
        AUTO_UPDATE_ENABLE: config.AUTO_UPDATE_ENABLE === 'true',
      });
    }
  }, [config, form]);

  const handleSave = async () => {
    try {
      const vals = await form.validateFields();
      setSaving(true);
      const res = await apiRequest('/api/config', {
        method: 'PUT',
        body: {
          config: {
            NOTIFY_TYPE: vals.NOTIFY_TYPE,
            HEALTH_FAIL_THRESHOLD: String(vals.HEALTH_FAIL_THRESHOLD),
            HEALTH_RESTART_COOLDOWN: String(vals.HEALTH_RESTART_COOLDOWN),
            BARK_URL: (vals.BARK_URL || '').trim(),
            WEBHOOK_URL: (vals.WEBHOOK_URL || '').trim(),
            TG_BOT_TOKEN: (vals.TG_BOT_TOKEN || '').trim(),
            TG_CHAT_ID: (vals.TG_CHAT_ID || '').trim(),
            UPDATE_CHECK_REPO: (vals.UPDATE_CHECK_REPO || '').trim(),
            GITHUB_TOKEN: (vals.GITHUB_TOKEN || '').trim(),
            AUTO_UPDATE_ENABLE: vals.AUTO_UPDATE_ENABLE ? 'true' : 'false',
          },
          apply: false,
        },
        onUnauthorized,
      });
      if (res.ok) {
        message.success('告警与巡检设置已保存');
        await onSaved();
      } else {
        message.error(res.data.error || '保存失败');
      }
    } catch (err) {
      if (err?.errorFields) return;
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      const res = await apiRequest('/api/actions/test-notify', { method: 'POST', body: {}, onUnauthorized });
      const elapsed = formatDuration(res.data.elapsed_ms);
      onLog(`发送测试告警（用时 ${elapsed}）`, res.data.output || '已发送', res.ok);
      if (res.ok) message.success(`测试告警已触发（用时 ${elapsed}）`);
      else message.error('测试告警发送失败');
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setTesting(false);
    }
  };

  return (
    <Card title="告警通知与自动巡检策略">
      <Form form={form} layout="vertical">
        <Row gutter={16}>
          <Col xs={24} md={8}>
            <Form.Item label="告警通知渠道" name="NOTIFY_TYPE">
              <Select
                options={[
                  { value: 'none', label: '关闭推送 (none)' },
                  { value: 'bark', label: 'Bark (iOS 推荐)' },
                  { value: 'webhook', label: 'Webhook（飞书 / 企微 / 钉钉）' },
                  { value: 'telegram', label: 'Telegram Bot' },
                ]}
              />
            </Form.Item>
          </Col>
          <Col xs={24} md={8}>
            <Form.Item label="代理故障切换阈值 (次)" name="HEALTH_FAIL_THRESHOLD">
              <InputNumber min={1} max={20} style={{ width: '100%' }} />
            </Form.Item>
          </Col>
          <Col xs={24} md={8}>
            <Form.Item label="DNS 异常重启冷却 (秒)" name="HEALTH_RESTART_COOLDOWN">
              <InputNumber min={0} max={86400} style={{ width: '100%' }} />
            </Form.Item>
          </Col>
        </Row>

        {notifyType === 'bark' && (
          <Form.Item label="Bark 推送地址 (BARK_URL)" name="BARK_URL">
            <Input placeholder="https://api.day.app/<device_key>" allowClear />
          </Form.Item>
        )}

        {notifyType === 'webhook' && (
          <Form.Item label="Webhook URL（自动识别飞书 / 企业微信 / 钉钉）" name="WEBHOOK_URL">
            <Input placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..." allowClear />
          </Form.Item>
        )}

        {notifyType === 'telegram' && (
          <Row gutter={16}>
            <Col xs={24} md={12}>
              <Form.Item label="Telegram Bot Token" name="TG_BOT_TOKEN">
                <Input.Password placeholder="123456:ABC-DEF..." />
              </Form.Item>
            </Col>
            <Col xs={24} md={12}>
              <Form.Item label="Telegram Chat ID" name="TG_CHAT_ID">
                <Input placeholder="-100123456789" />
              </Form.Item>
            </Col>
          </Row>
        )}

        <Row gutter={16}>
          <Col xs={24} md={10}>
            <Form.Item
              label="自动检查更新 GitHub 仓库 (UPDATE_CHECK_REPO)"
              name="UPDATE_CHECK_REPO"
              extra="每日定时对比该仓库最新 Release 与当前 VERSION。"
            >
              <Input placeholder="ctudoudou/Slipstream" />
            </Form.Item>
          </Col>
          <Col xs={24} md={9}>
            <Form.Item
              label="GitHub Token（可选，私有仓库查更新与下载必需）"
              name="GITHUB_TOKEN"
              extra="仅需对仓库的只读 Contents 权限。"
            >
              <Input.Password placeholder="github_pat_..." />
            </Form.Item>
          </Col>
          <Col xs={24} md={5}>
            <Form.Item
              label="发现新版本自动更新"
              name="AUTO_UPDATE_ENABLE"
              valuePropName="checked"
              extra="开启后每日定时自动静默升级"
            >
              <Switch checkedChildren="开启" unCheckedChildren="关闭" />
            </Form.Item>
          </Col>
        </Row>

        <Space wrap>
          <Button type="primary" icon={<SaveOutlined />} loading={saving} onClick={handleSave}>
            保存设置
          </Button>
          <Button icon={<BellOutlined />} loading={testing} onClick={handleTest}>
            发送测试告警
          </Button>
        </Space>
      </Form>
    </Card>
  );
}
