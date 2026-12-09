'use client';

import posthog from 'posthog-js';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useModelConnections } from '@/components/model-connections/useModelConnections';
import { PostHogEvent } from '@/constants/posthog-events';
import { useAppConfig } from '@/context/AppConfigContext';
import { useDograhAccount } from '@/context/DograhAccountContext';
import { type OnboardingActionKey, useOnboarding } from '@/context/OnboardingContext';
import { useAuth } from '@/lib/auth';

import { type ModelSetupChoice, ModelSetupModal } from './ModelSetupModal';

/** Pause an explicit action for setup, retaining the caller's input until it resumes. */
export function useModelSetup(source: 'builder' | 'call', enabled = true) {
    const { user, loading: authLoading } = useAuth();
    const organization = user && ('selectedTeam' in user ? user.selectedTeam?.id : 'organizationId' in user ? user.organizationId : '');
    const scope = user ? `${user.id}:${organization}` : null;
    const { config } = useAppConfig();
    const selfHosted = config?.deploymentMode === 'oss';
    // The agent builder still reports its own Telno-account status; the setup
    // dialog below no longer asks about it, because this installation runs on
    // the operator's own provider keys.
    const dograh = useDograhAccount(enabled && (selfHosted || source === 'builder'));
    // One saved provider connection means the organization already has models
    // to run on, so there is nothing to interrupt a call or a build for.
    const { connections, loading: connectionsLoading } = useModelConnections();
    const { loading: onboardingLoading, loadFailed: onboardingUnavailable, hasCompletedAction, markActionCompleted } = useOnboarding();
    const [open, setOpen] = useState(false);
    const resolve = useRef<((proceed: boolean) => void) | null>(null);
    const dismissalKey: OnboardingActionKey = `model_setup_dismissed:${organization ?? ''}`;
    const dismissed = hasCompletedAction(dismissalKey);
    const needsSetup = selfHosted && !connectionsLoading && connections.length === 0;
    // Wait for an in-flight dismissal read, but never block calls on an
    // unavailable optional preference. The context suppresses one-time UI
    // on failure; the backend still validates the configured providers.
    const checking = authLoading || !user || !config || (selfHosted && connectionsLoading) || (needsSetup && source === 'call' && onboardingLoading && !onboardingUnavailable);

    // Closing the caller, navigating away, or switching organizations must
    // never resume an abandoned request or call under a different account.
    useEffect(() => {
        setOpen(false);
        return () => { resolve.current?.(false); resolve.current = null; };
    }, [enabled, scope]);

    const ensureSetup = useCallback(async () => {
        if (!enabled || checking || resolve.current) return false;
        if (!needsSetup || (source === 'call' && dismissed)) return true;
        posthog.capture(PostHogEvent.MODEL_SETUP_SHOWN, { source, source_connections: connections.length });
        setOpen(true);
        return new Promise<boolean>(done => { resolve.current = done; });
    }, [enabled, checking, needsSetup, source, dismissed, connections.length]);

    const close = (proceed: boolean) => {
        setOpen(false);
        resolve.current?.(proceed);
        resolve.current = null;
    };

    const finish = (choice: ModelSetupChoice) => {
        posthog.capture(PostHogEvent.MODEL_SETUP_COMPLETED, { choice, source });
        // Skipping is an explicit "not now" and lets the call through; adding
        // keys navigates to the provider page, and the attempt is retried there
        // once a key is saved (saving one clears needsSetup).
        if (choice === 'skipped') {
            markActionCompleted(dismissalKey);
            close(true);
            return;
        }
        close(false);
    };

    return {
        dograh,
        selfHosted,
        checking,
        ensureSetup,
        setupModal: open ? <ModelSetupModal open onDone={finish} onCancel={() => close(false)} /> : null,
    };
}
