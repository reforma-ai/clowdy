import { PanelEmptyState } from '@clowdy/components/Panel';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { useState } from 'react';

type Greeting = { title: string; description: string };

const general: Greeting[] = [
    {
        get title() {
            return m.desktop_conversation_hey_there();
        },
        get description() {
            return m.desktop_conversation_what_are_we_working_on_today();
        },
    },
    {
        get title() {
            return m.desktop_conversation_ready_when_you_are();
        },
        get description() {
            return m.desktop_conversation_where_should_we_start();
        },
    },
    {
        get title() {
            return m.desktop_conversation_got_an_idea();
        },
        get description() {
            return m.desktop_conversation_let_s_figure_out_how_to_make_it_happen();
        },
    },
    {
        get title() {
            return m.desktop_conversation_what_s_on_your_mind();
        },
        get description() {
            return m.desktop_conversation_a_question_a_task_or_something_in_between();
        },
    },
    {
        get title() {
            return m.desktop_conversation_time_to_build();
        },
        get description() {
            return m.desktop_conversation_what_would_you_like_to_work_on();
        },
    },
    {
        get title() {
            return m.desktop_conversation_let_s_take_a_look();
        },
        get description() {
            return m.desktop_conversation_what_would_you_like_to_explore();
        },
    },
    {
        get title() {
            return m.desktop_conversation_one_step_at_a_time();
        },
        get description() {
            return m.desktop_conversation_what_shall_we_tackle_first();
        },
    },
];

const weekdays: Greeting[] = [
    {
        get title() {
            return m.desktop_conversation_slow_sunday();
        },
        get description() {
            return m.desktop_conversation_take_your_time_where_shall_we_start();
        },
    },
    {
        get title() {
            return m.desktop_conversation_it_s_monday();
        },
        get description() {
            return m.desktop_conversation_let_s_ease_into_the_week();
        },
    },
    {
        get title() {
            return m.desktop_conversation_happy_tuesday();
        },
        get description() {
            return m.desktop_conversation_what_shall_we_work_on_today();
        },
    },
    {
        get title() {
            return m.desktop_conversation_halfway_through_the_week();
        },
        get description() {
            return m.desktop_conversation_what_s_next_on_your_list();
        },
    },
    {
        get title() {
            return m.desktop_conversation_hello_thursday();
        },
        get description() {
            return m.desktop_conversation_got_something_in_mind();
        },
    },
    {
        get title() {
            return m.desktop_conversation_happy_friday();
        },
        get description() {
            return m.desktop_conversation_the_weekend_is_almost_here();
        },
    },
    {
        get title() {
            return m.desktop_conversation_easy_saturday();
        },
        get description() {
            return m.desktop_conversation_what_s_on_your_mind();
        },
    },
];

function greeting(): Greeting {
    const now = new Date();
    const hour = now.getHours();
    const time: Greeting =
        hour < 5
            ? {
                  get title() {
                      return m.desktop_conversation_still_up();
                  },
                  get description() {
                      return m.desktop_conversation_what_are_we_figuring_out_tonight();
                  },
              }
            : hour < 12
              ? {
                    get title() {
                        return m.desktop_conversation_morning();
                    },
                    get description() {
                        return m.desktop_conversation_what_s_on_the_agenda_today();
                    },
                }
              : hour < 18
                ? {
                      get title() {
                          return m.desktop_conversation_good_afternoon();
                      },
                      get description() {
                          return m.desktop_conversation_what_are_we_working_on();
                      },
                  }
                : {
                      get title() {
                          return m.desktop_conversation_evening();
                      },
                      get description() {
                          return m.desktop_conversation_what_s_on_your_mind_tonight();
                      },
                  };
    const choices = [...general, weekdays[now.getDay()]!, time];
    return choices[Math.floor(Math.random() * choices.length)]!;
}

/** A greeting stays in place while the empty chat is open. */
export function ChatGreeting({ className }: { className?: string }) {
    const [chosen] = useState(greeting);
    return (
        <PanelEmptyState
            fill={false}
            className={className}
            title={<Text variant="heading-2">{chosen.title}</Text>}
            description={chosen.description}
        />
    );
}
