import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import './index.css';
import { ToastProvider } from './ui/Toast.tsx';
import { LoginPage } from './auth/LoginPage.tsx';
import { RequireAuth } from './auth/RequireAuth.tsx';
import { ChatPage } from './chat/ChatPage.tsx';
import { UsagePage } from './usage/UsagePage.tsx';
import { SettingsPage } from './settings/SettingsPage.tsx';
import { CourseInfoPage } from './course/CourseInfoPage.tsx';
import { LibraryPage } from './library/LibraryPage.tsx';
import { ClassmatesPage } from './classmates/ClassmatesPage.tsx';
import { BoardPage } from './discussions/BoardPage.tsx';
import { AnnouncementsPage } from './announcements/AnnouncementsPage.tsx';
import { ComposePage } from './announcements/ComposePage.tsx';
import { StaffAssignmentsPage } from './assignments/StaffAssignmentsPage.tsx';
import { GradesPage } from './assignments/GradesPage.tsx';
import { StaffGroupsPage } from './groups/StaffGroupsPage.tsx';
import { StaffExamsPage } from './exams/StaffExamsPage.tsx';

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } });

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <BrowserRouter>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route element={<RequireAuth />}>
              <Route path="/" element={<ChatPage />} />
              <Route path="/chat/:threadId" element={<ChatPage />} />
              <Route path="/usage" element={<UsagePage />} />
              <Route path="/staff/usage" element={<Navigate to="/usage" replace />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="/course" element={<CourseInfoPage />} />
              <Route path="/library" element={<LibraryPage />} />
              <Route path="/classmates" element={<ClassmatesPage />} />
              <Route path="/posts" element={<BoardPage board="course" />} />
              <Route path="/posts/:threadId" element={<ChatPage />} />
              <Route path="/ask-ta" element={<BoardPage board="institute" />} />
              <Route path="/ask-ta/:threadId" element={<ChatPage />} />
              <Route path="/profile" element={<Navigate to="/settings" replace />} />
              <Route path="/announcements" element={<AnnouncementsPage />} />
              <Route path="/grades" element={<GradesPage />} />
              <Route path="/announcements/new" element={<ComposePage />} />
              <Route path="/announcements/:id/edit" element={<ComposePage />} />
              <Route path="/staff/assignments" element={<StaffAssignmentsPage />} />
              <Route path="/staff/assignments/new" element={<StaffAssignmentsPage mode="new" />} />
              <Route path="/staff/assignments/:assignmentId" element={<StaffAssignmentsPage />} />
              <Route path="/staff/assignments/:assignmentId/edit" element={<StaffAssignmentsPage mode="edit" />} />
              <Route path="/staff/groups" element={<StaffGroupsPage />} />
              <Route path="/staff/exams" element={<StaffExamsPage />} />
              <Route path="/staff/exams/new" element={<StaffExamsPage mode="new" />} />
              <Route path="/staff/exams/:examId" element={<StaffExamsPage />} />
              <Route path="/staff/exams/:examId/edit" element={<StaffExamsPage mode="edit" />} />
            </Route>
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </BrowserRouter>
      </ToastProvider>
    </QueryClientProvider>
  </React.StrictMode>,
);
