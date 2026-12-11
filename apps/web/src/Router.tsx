import { RouterProvider } from 'react-aria-components';
import { BrowserRouter, Navigate, Route, Routes, useNavigate } from 'react-router-dom';

import { AppContent } from './App';
import { OrganizationsPage, PeoplePage, PolicyPage, SpaceDetailPage, SpacesPage } from './administration/Pages';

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
                        <Route index element={<Navigate to="/organizations" replace />} />
                        <Route path="organizations" element={<OrganizationsPage />} />
                        <Route path="o/:organizationShortId/spaces" element={<SpacesPage />} />
                        <Route path="o/:organizationShortId/spaces/:spaceId" element={<SpaceDetailPage />} />
                        <Route path="o/:organizationShortId/people" element={<PeoplePage />} />
                        <Route path="o/:organizationShortId/policy" element={<PolicyPage />} />
                        <Route path="account" element={<></>} />
                        {['login', 'signup', 'forgot-password', 'reset-password', 'desktop-authorize'].map(path => (
                            <Route key={path} path={path} element={<Navigate to="/organizations" replace />} />
                        ))}
                        <Route path="*" element={<Navigate to="/organizations" replace />} />
                    </Route>
                </Routes>
            </Navigation>
        </BrowserRouter>
    );
}
