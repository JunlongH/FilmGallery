import React, { useEffect, useState } from 'react';
import { Button, Card, CardBody, Input, Spinner } from '@heroui/react';
import { ShieldCheck, ShieldAlert, Wifi } from 'lucide-react';
import { getAuthStatus, setupAccount, login, logout } from '../../api/auth';
import {
  getApiBase, setAuthToken, getAuthToken, clearAuthToken,
  isRemoteMode,
} from '../../api/core';

export default function PairingSettings() {
  const remote = isRemoteMode();
  const [configured, setConfigured] = useState(null);
  const [canSetup, setCanSetup] = useState(null);
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [token, setToken] = useState(getAuthToken());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const refreshStatus = async () => {
    setError('');
    try {
      const res = await getAuthStatus();
      setConfigured(!!res.configured);
      setCanSetup(typeof res.can_setup === 'boolean' ? res.can_setup : null);
    } catch (err) { setError(err?.message || '无法获取服务器状态'); }
  };

  useEffect(() => {
    refreshStatus();
  }, []);

  const submit = async () => {
    if (!username.trim() || password.length < 12) {
      setError('用户名不能为空，密码至少需要 12 个字符');
      return;
    }
    setBusy(true);
    setError('');
    try {
      if (!configured && (canSetup === true || (canSetup === null && !remote))) {
        await setupAccount(username.trim(), password);
        setConfigured(true);
      }
      const res = await login(username.trim(), password);
      setAuthToken(res.token);
      setToken(res.token);
      setPassword('');
    } catch (e) {
      clearAuthToken();
      setToken(null);
      setError(e?.message || '操作失败');
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    try { await logout(); } catch (_) {}
    clearAuthToken();
    setToken(null);
  };

  const setupAllowed = !configured && (canSetup === true || (canSetup === null && !remote));
  const needsLocalSetup = configured === false && canSetup === false;
  const title = token ? '已登录' : needsLocalSetup ? '服务器账户尚未初始化' : setupAllowed ? '设置服务器账户' : '登录服务器';
  return (
    <div className="space-y-6 max-w-3xl animate-fade-in">
      <Card>
        <CardBody className="p-6">
          <div className="flex items-center gap-3 mb-4">
            <div className="p-2 rounded-lg bg-primary-100 dark:bg-primary-900/30">
              {token || (!remote && configured) ? <ShieldCheck className="w-5 h-5 text-success" /> : <ShieldAlert className="w-5 h-5 text-warning" />}
            </div>
            <div>
              <h3 className="text-lg font-semibold">{title}</h3>
              <p className="text-sm text-zinc-500 dark:text-zinc-400">服务器地址：{getApiBase()}</p>
            </div>
          </div>

          {configured === null ? <div className="py-8">{error ? <><p className="text-danger">{error}</p><Button onPress={refreshStatus}>刷新状态</Button></> : <div className="flex justify-center"><Spinner /></div>}</div> : token ? (
            <Button color="danger" variant="flat" size="sm" onPress={disconnect}>退出登录</Button>
          ) : needsLocalSetup ? (
            <div className="space-y-4">
              <p className="text-sm text-zinc-500">请先在服务器本机初始化账户。NAS 用户可在容器终端按部署说明创建账户，或设置 FG_ADMIN_PASSWORD 后重启；完成后刷新状态。</p>
              <Button onPress={refreshStatus} isDisabled={busy}>刷新状态</Button>
            </div>
          ) : (
            <form className="space-y-4" onSubmit={event => { event.preventDefault(); if (!busy) submit(); }}>
              {error && <div className="p-3 rounded-lg bg-danger-50 text-danger text-sm">{error}</div>}
              <Input label="账户名" labelPlacement="outside" value={username} onValueChange={setUsername} autoComplete="username" />
              <Input
                label="密码"
                labelPlacement="outside"
                type="password"
                value={password}
                onValueChange={setPassword}
                autoComplete="current-password"
                description="密码至少需要 12 个字符"
                isInvalid={password.length > 0 && password.length < 12}
                errorMessage={`密码至少需要 12 个字符（当前已输入 ${password.length} 个）`}
              />
              <Button color="primary" type="submit" isLoading={busy} isDisabled={!username.trim() || password.length < 12}>
                <Wifi className="w-4 h-4 mr-2" /> {setupAllowed ? '设置并登录' : '登录'}
              </Button>
            </form>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
