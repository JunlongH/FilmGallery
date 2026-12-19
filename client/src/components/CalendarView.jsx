import React, { useLayoutEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Tabs, Tab } from '@heroui/react';
import { Calendar, Clock } from 'lucide-react';
import { LifeLogView } from './LifeLog';
import { TimelineView } from './Timeline';
import { agentUi } from './AIPanel/agentUi.mjs';

/**
 * CalendarView - Main view for Timeline and Life Log (Photo Calendar)
 * Uses HeroUI Tabs for modern, accessible tab switching
 *
 * mode: 'film' | 'digital'. Timeline is roll-based (film-only), so the
 * digital workspace shows the Life Log calendar directly without tabs.
 * mode is forwarded to LifeLogView so its photo queries stay workspace-pure.
 */
export default function CalendarView({ mode }) {
  const [viewMode, setViewMode] = useState(mode === 'digital' ? 'calendar' : 'timeline');
  const { pathname, search, hash, key } = useLocation();
  const tabs = useMemo(() => ({
    show_timeline: () => setViewMode('timeline'),
    show_calendar: () => setViewMode('calendar'),
  }), []);

  useLayoutEffect(() => {
    if (mode !== 'film' || pathname !== '/calendar' || search || hash) return;
    return agentUi.register('calendar', {
      active: viewMode === 'timeline' ? 'timeline' : 'life_log',
      actions: tabs,
    });
  }, [mode, pathname, search, hash, key, viewMode, tabs]);

  if (mode === 'digital') {
    return (
      <div className="h-full flex flex-col">
        <div className="flex-1 overflow-auto">
          <LifeLogView mode={mode} />
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col">
      {/* Header with Tab Switcher */}
      <div className="px-6 pt-8 pb-4">
        <Tabs
          selectedKey={viewMode}
          onSelectionChange={tab => {
            if (tab === 'timeline') tabs.show_timeline();
            if (tab === 'calendar') tabs.show_calendar();
          }}
          variant="solid"
          color="primary"
          size="md"
          classNames={{
            base: "w-fit",
            tabList: "gap-2 bg-default-100 p-1 rounded-lg",
            cursor: "bg-primary shadow-sm",
            tab: "px-4 py-2 data-[selected=true]:text-primary-foreground",
            tabContent: "group-data-[selected=true]:text-primary-foreground font-medium"
          }}
        >
          <Tab
            key="timeline"
            title={
              <div className="flex items-center gap-2">
                <Clock size={16} />
                <span>Timeline</span>
              </div>
            }
          />
          <Tab
            key="calendar"
            title={
              <div className="flex items-center gap-2">
                <Calendar size={16} />
                <span>Life Log</span>
              </div>
            }
          />
        </Tabs>
      </div>

      {/* Content Area */}
      <div className="flex-1 overflow-auto">
        {viewMode === 'calendar' ? <LifeLogView mode={mode} /> : <TimelineView />}
      </div>
    </div>
  );
}
