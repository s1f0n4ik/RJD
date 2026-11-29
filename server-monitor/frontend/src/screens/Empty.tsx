import { Icon, type IconName } from '@rjd/app/Icons';

interface EmptyProps {
    icon: IconName;
    title: string;
    text: string;
    action?: React.ReactNode;
}

export function Empty({ icon, title, text, action }: EmptyProps) {
    return (
        <section className="screen">
            <div className="sm-scroll">
                <div className="empty">
                    <Icon name={icon} size={34} />
                    <b>{title}</b>
                    <p>{text}</p>
                    {action}
                </div>
            </div>
        </section>
    );
}
