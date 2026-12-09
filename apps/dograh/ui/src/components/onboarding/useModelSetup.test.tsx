import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { useModelSetup } from './useModelSetup';

const mocks = vi.hoisted(() => ({
    deploymentMode: 'oss', dismissed: new Set<string>(), connections: [] as string[],
    organizationId: '1',
    refresh: vi.fn(), markAction: vi.fn(), push: vi.fn(), capture: vi.fn(), proceed: vi.fn(), cancelled: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock('posthog-js', () => ({ default: { capture: mocks.capture } }));
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: { id: '1', organizationId: mocks.organizationId }, loading: false }) }));
vi.mock('@/context/AppConfigContext', () => ({ useAppConfig: () => ({ config: { deploymentMode: mocks.deploymentMode } }) }));
vi.mock('@/context/DograhAccountContext', () => ({ useDograhAccount: () => ({ status: 'missing', refresh: mocks.refresh }) }));
vi.mock('@/context/OnboardingContext', () => ({ useOnboarding: () => ({ loading: false, hasCompletedAction: (key: string) => mocks.dismissed.has(key), markActionCompleted: mocks.markAction }) }));
vi.mock('@/components/model-connections/useModelConnections', () => ({
    useModelConnections: () => ({ connections: mocks.connections.map(uuid => ({ uuid })), loading: false }),
}));

function Action({ source = 'call', enabled = true }: { source?: 'call' | 'builder'; enabled?: boolean }) {
    const { ensureSetup, setupModal, checking } = useModelSetup(source, enabled);
    return <>
        <button disabled={checking} onClick={async () => { if (await ensureSetup()) mocks.proceed(); else mocks.cancelled(); }}>Try action</button>
        {setupModal}
    </>
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.deploymentMode = 'oss';
    mocks.dismissed = new Set();
    mocks.connections = [];
    mocks.organizationId = '1';
    mocks.markAction.mockImplementation((key: string) => { mocks.dismissed.add(key); });
});

it('asks for provider keys on the first call attempt and remembers an explicit skip', async () => {
    const { unmount } = render(<Action />);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByText('Try action'));
    expect(screen.getByRole('dialog', { name: 'Set up AI models' })).toBeTruthy();
    expect(mocks.proceed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Skip for now'));
    await waitFor(() => expect(mocks.proceed).toHaveBeenCalledOnce());
    expect(mocks.markAction).toHaveBeenCalledWith('model_setup_dismissed:1');
    unmount();
    render(<Action />);
    fireEvent.click(screen.getByText('Try action'));
    await waitFor(() => expect(mocks.proceed).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('dialog')).toBeNull();
});

it('offers only the provider-key path, with no hosted models to pick', async () => {
    render(<Action />);
    fireEvent.click(screen.getByText('Try action'));
    expect(screen.getByRole('button', { name: /Add provider keys/ })).toBeTruthy();
    expect(screen.queryByText('Telno models')).toBeNull();
    expect(screen.queryByText('Recommended')).toBeNull();
    expect(screen.queryByText(/verification code/)).toBeNull();
});

it('routes to provider setup instead of starting the call', async () => {
    render(<Action />);
    fireEvent.click(screen.getByText('Try action'));
    fireEvent.click(screen.getByRole('button', { name: /Add provider keys/ }));
    await waitFor(() => expect(mocks.cancelled).toHaveBeenCalledOnce());
    expect(mocks.push).toHaveBeenCalledWith('/provider-connections/new');
    expect(mocks.proceed).not.toHaveBeenCalled();
    expect(mocks.markAction).not.toHaveBeenCalled();
});

it('cancels the attempt when the dialog is closed without choosing', async () => {
    render(<Action />);
    fireEvent.click(screen.getByText('Try action'));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(mocks.cancelled).toHaveBeenCalledOnce());
    expect(mocks.proceed).not.toHaveBeenCalled();
    expect(mocks.markAction).not.toHaveBeenCalled();
});

it('does not interrupt once a provider connection is saved', async () => {
    mocks.connections = ['a23ec770-1495-45ae-bbec-eee1c0d4402f'];
    render(<Action />);
    fireEvent.click(screen.getByText('Try action'));
    await waitFor(() => expect(mocks.proceed).toHaveBeenCalledOnce());
    expect(screen.queryByRole('dialog')).toBeNull();
});

it('still asks when the organization has no connections, even for the builder', async () => {
    render(<Action source="builder" />);
    fireEvent.click(screen.getByText('Try action'));
    expect(screen.getByRole('dialog', { name: 'Set up AI models' })).toBeTruthy();
});

it('leaves hosted installations unchanged', async () => {
    mocks.deploymentMode = 'saas';
    render(<Action />);
    fireEvent.click(screen.getByText('Try action'));
    await waitFor(() => expect(mocks.proceed).toHaveBeenCalledOnce());
    expect(screen.queryByRole('dialog')).toBeNull();
});

it('cancels a pending action on unmount', async () => {
    const { unmount } = render(<Action />);
    fireEvent.click(screen.getByText('Try action'));
    unmount();
    await waitFor(() => expect(mocks.cancelled).toHaveBeenCalledOnce());
    expect(mocks.proceed).not.toHaveBeenCalled();
});

it('cancels a pending action when its caller closes', async () => {
    const { rerender } = render(<Action />);
    fireEvent.click(screen.getByText('Try action'));
    rerender(<Action enabled={false} />);
    await waitFor(() => expect(mocks.cancelled).toHaveBeenCalledOnce());
    expect(screen.queryByRole('dialog')).toBeNull();
});

it('cancels a pending action when the organization changes', async () => {
    const { rerender } = render(<Action />);
    fireEvent.click(screen.getByText('Try action'));
    mocks.organizationId = '2';
    rerender(<Action />);
    await waitFor(() => expect(mocks.cancelled).toHaveBeenCalledOnce());
    expect(screen.queryByRole('dialog')).toBeNull();
});
