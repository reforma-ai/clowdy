import { RouterProvider } from 'react-aria-components';
import { BrowserRouter, Navigate, Route, Routes, useNavigate } from 'react-router-dom';

import { AppContent } from './App';

import type { ReactNode } from 'react';

function Navigation({ children }: { children: ReactNode }) {
    const navigate = useNavigate();
    return <RouterProvider navigate={navigate}>{children}</RouterProvider>;
}
export function Router() {
    return (
        <BrowserRouter>
            <Navigation>
                <Routes>
                    <Route element={<AppContent />}>
                        <Route index element={<></>} />
                        <Route path="organizations" element={<></>} />
                        <Route path="o/:organizationShortId/spaces" element={<></>} />
                        <Route path="o/:organizationShortId/spaces/:spaceId" element={<></>} />
                        <Route path="o/:organizationShortId/people" element={<></>} />
                        <Route path="account" element={<></>} />
                        {['login', 'signup', 'forgot-password', 'reset-password', 'desktop-authorize'].map(path => (
                            <Route key={path} path={path} element={<></>} />
                        ))}
                        <Route path="connect/:service" element={<></>} />
                        <Route path="*" element={<Navigate to="/" replace />} />
                    </Route>
                </Routes>
            </Navigation>
        </BrowserRouter>
    );
}
