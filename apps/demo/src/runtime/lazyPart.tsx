import { Component, type ComponentType, lazy, Suspense } from 'react';

/** A part of the app that is loaded when it is first shown. One that can't be loaded shows nothing, and the next opening tries again. */
export function lazyPart<Props extends object>(load: () => Promise<{ default: ComponentType<Props> }>) {
    let Part = lazy(load);

    return class LazyPart extends Component<Props, { hasFailed: boolean }> {
        override state = { hasFailed: false };

        static getDerivedStateFromError() {
            return { hasFailed: true };
        }

        override componentDidCatch() {
            // React keeps the failure of a lazy component for good.
            Part = lazy(load);
        }

        override render() {
            if (this.state.hasFailed) return null;

            return (
                <Suspense fallback={null}>
                    <Part {...this.props} />
                </Suspense>
            );
        }
    };
}
