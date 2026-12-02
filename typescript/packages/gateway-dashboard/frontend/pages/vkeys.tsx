import { useRouter } from 'next/router';
import { useEffect } from 'react';
import { Management } from '../components/management.js';
import { useUserManagement } from '../components/user-management/features.js';

/**
 * The virtual keys of a gateway without user management. A gateway with user
 * management has API keys instead, so the page leads there.
 */
export default function VirtualKeys() {
  const router = useRouter();
  const userManagement = useUserManagement() !== null;
  useEffect(() => {
    if (userManagement) void router.replace({ pathname: '/api-keys/' });
  }, [userManagement]);
  return userManagement ? null : <Management kind="vkeys" />;
}
