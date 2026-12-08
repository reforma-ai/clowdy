import { PanelEmptyState } from '@clowdy/components/Panel';
import { Text } from '@clowdy/components/Text';
import { useState } from 'react';

type Greeting = { title: string; description: string };

const general: Greeting[] = [
    { title: 'Hey there 👋', description: 'What are we working on today?' },
    { title: 'Ready when you are', description: 'Where should we start?' },
    { title: 'Got an idea? 💡', description: 'Let’s figure out how to make it happen' },
    { title: 'What’s on your mind?', description: 'A question, a task, or something in between' },
    { title: 'Time to build 🛠️', description: 'What would you like to work on?' },
    { title: 'Let’s take a look 🔍', description: 'What would you like to explore?' },
    { title: 'One step at a time', description: 'What shall we tackle first?' },
];

const weekdays: Greeting[] = [
    { title: 'Slow Sunday 🌿', description: 'Take your time, where shall we start?' },
    { title: 'It’s Monday ☕', description: 'Let’s ease into the week' },
    { title: 'Happy Tuesday 👋', description: 'What shall we work on today?' },
    { title: 'Halfway through the week 🌤️', description: 'What’s next on your list?' },
    { title: 'Hello, Thursday ✨', description: 'Got something in mind?' },
    { title: 'Happy Friday 🎉', description: 'The weekend is almost here' },
    { title: 'Easy Saturday ☕', description: 'What’s on your mind?' },
];

function greeting(): Greeting {
    const now = new Date();
    const hour = now.getHours();
    const time: Greeting =
        hour < 5
            ? { title: 'Still up? 🌙', description: 'What are we figuring out tonight?' }
            : hour < 12
              ? { title: 'Morning! ☕', description: 'What’s on the agenda today?' }
              : hour < 18
                ? { title: 'Good afternoon ☀️', description: 'What are we working on?' }
                : { title: 'Evening! 🌙', description: 'What’s on your mind tonight?' };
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
