'use client';

import { ArrowRight } from 'lucide-react';
import { useRouter } from 'next/navigation';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

export type ModelSetupChoice = 'own_keys' | 'skipped';

type ModelSetupModalProps = {
    open: boolean;
    onDone: (choice: ModelSetupChoice) => void;
    onCancel: () => void;
};

/**
 * Shown on a builder submission or call attempt: where agents get their LLM,
 * voice and transcription models.
 *
 * This installation runs on the operator's own provider keys, so the hosted
 * models are not offered here — provider setup is the only path, and it is the
 * default (and primary) action rather than one choice beside another.
 */
export function ModelSetupModal({ open, onDone, onCancel }: ModelSetupModalProps) {
    const router = useRouter();

    const finish = (choice: ModelSetupChoice, path?: string) => {
        onDone(choice);
        if (path) router.push(path);
    };

    return <Dialog open={open} onOpenChange={next => { if (!next) onCancel(); }}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[600px]">
            <DialogHeader>
                <DialogTitle>Set up AI models</DialogTitle>
                <DialogDescription>
                    Your agents need large language models to hold a conversation.
                    This installation uses the provider keys you add here. You can change them later on the Models page.
                </DialogDescription>
            </DialogHeader>

            <section aria-labelledby="model-setup-own-keys" className="space-y-3 rounded-lg border border-primary/40 p-4">
                <div>
                    <h3 id="model-setup-own-keys" className="font-medium">Your own provider keys</h3>
                    <p className="mt-1 text-sm text-muted-foreground">
                        Use API keys from the LLM, voice and transcription providers you already have —
                        for example Deepgram for speech-to-text and text-to-speech.
                    </p>
                </div>
                <Button onClick={() => finish('own_keys', '/provider-connections/new')}>
                    Add provider keys<ArrowRight className="h-4 w-4" />
                </Button>
            </section>

            <DialogFooter>
                <Button variant="ghost" onClick={() => finish('skipped')}>Skip for now</Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>;
}
