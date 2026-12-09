/** The Google and Microsoft scopes of the `oauth.google` and `oauth.microsoft` options, apart from the routes so the provider reads them without them */

/** Gmail scopes the provider knows with `oauth.google`, and what the consent page says about them */
export const GOOGLE_SCOPES: Record<string, string> = {
    'https://mail.google.com/': 'Read, compose, send and permanently delete all your email from Gmail',
    'https://www.googleapis.com/auth/gmail.modify': 'Read, compose and send emails from your Gmail account',
    'https://www.googleapis.com/auth/gmail.readonly': 'View your email messages and settings',
    'https://www.googleapis.com/auth/gmail.metadata': 'View your email message metadata such as labels and headers',
    'https://www.googleapis.com/auth/gmail.send': 'Send email on your behalf',
    'https://www.googleapis.com/auth/gmail.compose': 'Manage drafts and send emails',
    'https://www.googleapis.com/auth/gmail.insert': 'Add emails into your Gmail mailbox',
    'https://www.googleapis.com/auth/gmail.labels': 'See and edit your email labels',
    'https://www.googleapis.com/auth/pubsub': 'View and manage Pub/Sub topics and subscriptions',
    'https://www.googleapis.com/auth/cloud-platform': 'See, edit, configure and delete your Google Cloud data',
    'https://www.googleapis.com/auth/calendar': 'See, edit, share and permanently delete all the calendars you can access using Google Calendar',
    'https://www.googleapis.com/auth/calendar.readonly': 'See and download any calendar you can access using your Google Calendar',
    'https://www.googleapis.com/auth/calendar.events': 'View and edit events on all your calendars',
    'https://www.googleapis.com/auth/calendar.events.readonly': 'View events on all your calendars',
    'https://www.googleapis.com/auth/contacts': 'See, edit, download and permanently delete your contacts',
    'https://www.googleapis.com/auth/contacts.readonly': 'See and download your contacts',
    'https://www.googleapis.com/auth/tasks': 'Create, edit, organize and delete all your tasks',
    'https://www.googleapis.com/auth/tasks.readonly': 'View your tasks',
    'https://www.googleapis.com/auth/userinfo.email': 'See your primary email address',
    'https://www.googleapis.com/auth/userinfo.profile': 'See your personal info',
    email: 'See your primary email address',
    profile: 'See your personal info'
};

/** The Microsoft Graph scopes of the `oauth.microsoft` option */
export const MICROSOFT_SCOPES: Record<string, string> = Object.fromEntries(
    [
        'Mail.Read',
        'Mail.ReadWrite',
        'Mail.ReadBasic',
        'Mail.Send',
        'User.Read',
        'MailboxSettings.Read',
        'Calendars.Read',
        'Calendars.ReadWrite',
        'Contacts.Read',
        'Contacts.ReadWrite',
        'Tasks.Read',
        'Tasks.ReadWrite',
        'IMAP.AccessAsUser.All',
        'SMTP.Send',
        '.default'
    ].flatMap(name => [
        [name, 'Microsoft Graph ' + name],
        ['https://graph.microsoft.com/' + name, 'Microsoft Graph ' + name],
        ['https://outlook.office.com/' + name, 'Outlook ' + name]
    ])
);
