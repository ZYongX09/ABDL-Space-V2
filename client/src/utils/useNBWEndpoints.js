import { useEffect, useSyncExternalStore } from 'react';
import { getNBWEndpointState, subscribeNBWEndpoints } from './nbwEndpoints.js';
import { getNBWOAuthStatus, initNBWConfig, subscribeNBWOAuth } from './nbwOAuth.js';

export const useNBWEndpoints = () => useSyncExternalStore(subscribeNBWEndpoints, getNBWEndpointState, getNBWEndpointState);

/** OAuth 状态本身不触发网络请求；仅展示可授权入口时注册配置 consumer。 */
export function useNBWOAuth(active = false) {
  const status = useSyncExternalStore(subscribeNBWOAuth, getNBWOAuthStatus, getNBWOAuthStatus);
  useEffect(() => active ? initNBWConfig() : undefined, [active]);
  return status;
}
