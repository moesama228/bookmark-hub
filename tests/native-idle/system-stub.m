// Preserve the idle wake observer. No preferences, OS permission requests,
// login registration, frame autosave, application launches or user notifications.
#import <AppKit/AppKit.h>

typedef void (*BHAction)(void);
typedef void (*BHReply)(uint64_t, int);

void bh_observe(BHAction wake, BHAction open) {
    (void)open;
    static id observer;
    if (observer) return;
    observer = [NSWorkspace.sharedWorkspace.notificationCenter
        addObserverForName:NSWorkspaceDidWakeNotification object:nil queue:NSOperationQueue.mainQueue
        usingBlock:^(NSNotification *note) { (void)note; wake(); }];
}

int bh_login(int desired) { (void)desired; return 0; }
int bh_dock_preference(int visible) { (void)visible; return 1; }
int bh_copy(const char *text) { (void)text; return 0; }
void bh_frame(void *raw) { (void)raw; }
void bh_alert(int count) { (void)count; }
void bh_settings(int notifications, uint64_t context, BHReply reply) {
    (void)notifications;
    reply(context, 0);
}
void bh_notifications(int desired, uint64_t context, BHReply reply) {
    (void)desired;
    reply(context, 0);
}
void bh_browser(int choice, uint64_t context, BHReply reply) {
    (void)choice;
    reply(context, 0);
}
