import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import APIKeysPage from './page';

const state = vi.hoisted(() => ({
    auth: { user: { id: 'user' }, loading: false, getAccessToken: vi.fn(), redirectToLogin: vi.fn() },
    getApiKeys: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({ useAuth: () => state.auth }));
vi.mock('@/context/AppConfigContext', () => ({ useAppConfig: () => ({ config: { deploymentMode: 'oss' } }) }));
vi.mock('@/hooks/useOrganizationTimezone', () => ({ useOrganizationTimezone: () => 'UTC' }));
vi.mock('@/lib/logger', () => ({ default: { debug: vi.fn() } }));
vi.mock('@/client/sdk.gen', () => ({
    getApiKeysApiV1UserApiKeysGet: state.getApiKeys,
    createApiKeyApiV1UserApiKeysPost: vi.fn(),
    archiveApiKeyApiV1UserApiKeysApiKeyIdDelete: vi.fn(),
    reactivateApiKeyApiV1UserApiKeysApiKeyIdReactivatePut: vi.fn(),
}));

beforeEach(() => {
    vi.resetAllMocks();
    state.auth.getAccessToken.mockResolvedValue('access-token');
    state.getApiKeys.mockResolvedValue({ data: [] });
});

describe('developer portal', () => {
    it('lists API keys and offers no Telno service keys', async () => {
        render(<APIKeysPage />);
        await screen.findByText('No API keys found');

        expect(screen.getByText('API Keys')).toBeDefined();
        expect(screen.getByRole('button', { name: 'Create New Key' })).toBeDefined();
        expect(state.getApiKeys).toHaveBeenCalledTimes(1);

        expect(screen.queryByText('Telno Service Keys')).toBeNull();
        expect(screen.queryByText('No service keys found')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Create Service Key' })).toBeNull();
    });
});
