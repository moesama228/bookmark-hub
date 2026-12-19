// Exercise the shipping Objective-C bridge against in-memory services. Apple
// headers provide the real SDK constants. Only Foundation is linked. The
// runner also audits the binary's imports before executing this fixture.
#import <AppKit/AppKit.h>
#import <ServiceManagement/ServiceManagement.h>
#import <UserNotifications/UserNotifications.h>

static int checks;
#define CHECK(expr) do { checks++; if (!(expr)) { \
    fprintf(stderr, "Bridge check failed at %d: %s\n", __LINE__, #expr); exit(1); } } while (0)

static BOOL installed, failed, requireApproval, pendingRegistration;
static int registered, unregistered, loginSettings;
static SMAppServiceStatus loginStatus;
@interface TestBundle : NSObject
@property(readonly) NSString *bundleIdentifier;
@property(readonly) NSURL *bundleURL;
@end
@implementation TestBundle
+ (instancetype)mainBundle { return installed ? [self new] : nil; }
- (NSString *)bundleIdentifier { return @"example.fixture"; }
- (NSURL *)bundleURL { return [NSURL fileURLWithPath:@"/Fixture.app"]; }
@end

@interface TestLogin : NSObject
@property(readonly) SMAppServiceStatus status;
@end
@implementation TestLogin
+ (instancetype)mainAppService { return [self new]; }
+ (void)openSystemSettingsLoginItems { loginSettings++; }
- (SMAppServiceStatus)status { return loginStatus; }
- (BOOL)registerAndReturnError:(NSError **)error {
    registered++;
    if (failed) return NO;
    if (pendingRegistration) return YES;
    loginStatus = requireApproval ? SMAppServiceStatusRequiresApproval : SMAppServiceStatusEnabled;
    return YES;
}
- (BOOL)unregisterAndReturnError:(NSError **)error {
    unregistered++;
    if (failed) return NO;
    loginStatus = SMAppServiceStatusNotRegistered;
    return YES;
}
@end

static BOOL optedIn, dockHidden;
static NSString *lastCopy;
static int removedPending, removedDelivered, requested, posted, queried;
@interface TestDefaults : NSObject
@end
@implementation TestDefaults
+ (instancetype)standardUserDefaults { return [self new]; }
- (BOOL)boolForKey:(NSString *)key {
    if ([key isEqual:@"BookmarkHubHideDock"]) return dockHidden;
    CHECK([key isEqual:@"BookmarkHubIncidentNotifications"]);
    return optedIn;
}
- (void)setBool:(BOOL)value forKey:(NSString *)key {
    if ([key isEqual:@"BookmarkHubHideDock"]) { dockHidden = value; return; }
    CHECK([key isEqual:@"BookmarkHubIncidentNotifications"]);
    optedIn = value;
}
@end

@interface TestClipboard : NSObject
@end
@implementation TestClipboard
+ (instancetype)generalPasteboard { return [self new]; }
- (void)clearContents { lastCopy = nil; }
- (BOOL)setString:(NSString *)value forType:(NSString *)type {
    CHECK(!lastCopy && [type isEqual:@"text"]);
    lastCopy = value;
    return YES;
}
@end

@interface TestSettings : NSObject
@property UNAuthorizationStatus authorizationStatus;
@property UNNotificationSetting alertSetting;
@property UNAlertStyle alertStyle;
@end
@implementation TestSettings
@end

@interface TestContent : NSObject
@property(copy) NSString *title, *body;
@end
@implementation TestContent
+ (instancetype)requestWithIdentifier:(NSString *)tag content:(TestContent *)content trigger:(id)trigger {
    CHECK([tag isEqual:@"bookmark-hub.needs-review"] && !trigger);
    return content;
}
@end

static TestSettings *settings;
static TestContent *message;
static NSError *fixtureError;
@protocol TestDelegate <NSObject>
@end
@interface TestCenter : NSObject
@property(weak) id delegate;
@end
@implementation TestCenter
+ (instancetype)currentNotificationCenter {
    static TestCenter *center;
    if (!center) center = [self new];
    return center;
}
- (void)getNotificationSettingsWithCompletionHandler:(void (^)(TestSettings *))completion {
    queried++;
    completion(settings);
}
- (void)requestAuthorizationWithOptions:(UNAuthorizationOptions)opts
                    completionHandler:(void (^)(BOOL, NSError *))completion {
    requested++;
    CHECK(opts == UNAuthorizationOptionAlert);
    completion(settings.authorizationStatus == UNAuthorizationStatusAuthorized, failed ? fixtureError : nil);
}
- (void)addNotificationRequest:(TestContent *)request withCompletionHandler:(void (^)(NSError *))completion {
    posted++;
    message = request;
    completion(nil);
}
- (void)removePendingNotificationRequestsWithIdentifiers:(NSArray *)tags {
    CHECK([tags isEqual:@[@"bookmark-hub.needs-review"]]);
    removedPending++;
}
- (void)removeDeliveredNotificationsWithIdentifiers:(NSArray *)tags {
    CHECK([tags isEqual:@[@"bookmark-hub.needs-review"]]);
    removedDelivered++;
}
@end
@interface TestResponse : NSObject
@property(copy) NSString *actionIdentifier;
@end
@implementation TestResponse
@end

static NSNotificationCenter *localWake;
static BOOL found;
static NSString *target, *address;
@interface TestWorkspace : NSObject
@property(readonly) NSNotificationCenter *notificationCenter;
@end
@implementation TestWorkspace
+ (instancetype)sharedWorkspace { return [self new]; }
+ (instancetype)configuration { return [self new]; }
- (NSNotificationCenter *)notificationCenter { return localWake; }
- (NSURL *)URLForApplicationWithBundleIdentifier:(NSString *)identifier {
    target = identifier;
    return found ? [NSURL fileURLWithPath:@"/Browser.app"] : nil;
}
- (void)openURLs:(NSArray<NSURL *> *)urls withApplicationAtURL:(NSURL *)app
   configuration:(TestWorkspace *)config completionHandler:(void (^)(NSRunningApplication *, NSError *))done {
    CHECK(NSThread.isMainThread && urls.count == 1 && [app.path isEqual:@"/Browser.app"] && config);
    address = urls.firstObject.absoluteString;
    done(failed ? nil : (NSRunningApplication *)self, failed ? fixtureError : nil);
}
- (BOOL)openURL:(NSURL *)url { address = url.absoluteString; return !failed; }
@end

@interface TestFrame : NSObject
@property(copy) NSString *restored, *autosave;
@end
@implementation TestFrame
- (BOOL)setFrameUsingName:(NSString *)name { self.restored = name; return YES; }
- (BOOL)setFrameAutosaveName:(NSString *)name { self.autosave = name; return YES; }
@end

// Import the actual code after substituting just the service boundaries.
// No method swizzling and no changes to the user's application or defaults.
#define NSBundle TestBundle
#define SMAppService TestLogin
#define NSUserDefaults TestDefaults
#define NSPasteboard TestClipboard
#define NSPasteboardTypeString @"text"
#define UNNotificationSettings TestSettings
#define UNUserNotificationCenter TestCenter
#define UNUserNotificationCenterDelegate TestDelegate
#define UNNotificationResponse TestResponse
#define UNNotificationDefaultActionIdentifier @"open"
#define UNMutableNotificationContent TestContent
#define UNNotificationRequest TestContent
#define NSWorkspace TestWorkspace
#define NSWorkspaceOpenConfiguration TestWorkspace
#define NSWorkspaceDidWakeNotification @"local-wake"
#define NSWindow TestFrame
#import "../../apps/desktop/src-tauri/src/macos.m"

static int wakes, opened, result, replies;
static uint64_t ticket;
static void wake(void) { wakes++; }
static void openReview(void) { opened++; }
static void receive(uint64_t context, int value) {
    CHECK(context == ticket && ++replies == 1);
    result = value;
}
static void drain(void) {
    __block BOOL done = NO;
    dispatch_async(dispatch_get_main_queue(), ^{ done = YES; });
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:2];
    while (!done && deadline.timeIntervalSinceNow > 0)
        [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.005]];
    CHECK(done);
}
static int call(void (*fn)(int, uint64_t, BHReply), int mode) {
    replies = 0;
    fn(mode, ++ticket, receive);
    drain();
    CHECK(replies == 1);
    return result;
}
static void checkLogin(void) {
    installed = NO;
    CHECK(bh_login(1) == 3 && !registered);
    CHECK(call(bh_notifications, 1) == 3 && !requested);
    installed = YES;
    CHECK(bh_login(-1) == 0 && !registered);
    requireApproval = YES;
    CHECK(bh_login(1) == 2 && registered == 1);
    CHECK(bh_login(1) == 2 && registered == 1);
    CHECK(bh_login(0) == 0 && unregistered == 1);
    failed = YES;
    CHECK(bh_login(1) == -1);
    failed = requireApproval = NO;
    CHECK(bh_login(1) == 1);
    CHECK(bh_login(-1) == 1 && registered == 3);
    failed = YES;
    CHECK(bh_login(0) == -1 && bh_login(-1) == 1);
    failed = NO;
    CHECK(bh_login(0) == 0 && unregistered == 3);
    CHECK(call(bh_settings, 0) == 1 && loginSettings == 1);

    // A signed app with no login-item record can report NotFound on first launch.
    loginStatus = SMAppServiceStatusNotFound;
    CHECK(bh_login(-1) == 0 && registered == 3);
    CHECK(bh_login(0) == 0 && unregistered == 3);
    CHECK(bh_login(1) == 1 && registered == 4);
    CHECK(bh_login(1) == 1 && registered == 4);
    CHECK(bh_login(0) == 0 && unregistered == 4);

    // Never report a successful change until the service confirms its state.
    loginStatus = SMAppServiceStatusNotFound;
    failed = YES;
    CHECK(bh_login(1) == -1 && registered == 5);
    failed = NO;
    pendingRegistration = YES;
    CHECK(bh_login(1) == -1 && registered == 6);
    pendingRegistration = NO;
    CHECK(bh_login(-1) == 0 && registered == 6);
    requireApproval = YES;
    CHECK(bh_login(1) == 2 && registered == 7);
    CHECK(bh_login(1) == 2 && registered == 7);
    CHECK(bh_login(0) == 0 && unregistered == 5);
    requireApproval = NO;
}
static void checkNotifications(void) {
    settings = [TestSettings new];
    CHECK(call(bh_notifications, -1) == 0 && !requested && !queried);
    bh_alert(1); drain();
    CHECK(!posted);
    failed = YES;
    CHECK(call(bh_notifications, 1) == -1 && !optedIn);
    failed = NO;
    settings.authorizationStatus = UNAuthorizationStatusDenied;
    CHECK(call(bh_notifications, 1) == 2 && optedIn);
    settings.authorizationStatus = UNAuthorizationStatusProvisional;
    settings.alertSetting = UNNotificationSettingDisabled;
    CHECK(call(bh_notifications, -1) == 4);
    settings.authorizationStatus = UNAuthorizationStatusAuthorized;
    settings.alertSetting = UNNotificationSettingEnabled;
    settings.alertStyle = UNAlertStyleNone;
    CHECK(call(bh_notifications, -1) == 4);
    settings.alertStyle = UNAlertStyleBanner;
    CHECK(call(bh_notifications, -1) == 1 && requested == 2);
    bh_alert(3); drain();
    CHECK(posted == 1 && [message.title isEqual:@"书签变更需要确认"]);
    CHECK([message.body isEqual:@"有浏览器已暂停自动写入。点此查看原因和处理方案。"]);
    bh_alert(0); drain();
    CHECK(removedPending == 1 && removedDelivered == 1);
    CHECK(call(bh_notifications, 0) == 0 && !optedIn);
    CHECK(removedPending == 2 && removedDelivered == 2);
    bh_alert(1); drain();
    CHECK(posted == 1);
    CHECK(call(bh_settings, 1) == 1 && [address containsString:@"Notifications-Settings"]);
    failed = YES;
    CHECK(call(bh_settings, 1) == 0);
    failed = NO;

    localWake = [NSNotificationCenter new];
    bh_observe(wake, openReview);
    bh_observe(wake, openReview);
    [localWake postNotificationName:@"local-wake" object:nil];
    CHECK(wakes == 1);
    TestCenter *center = TestCenter.currentNotificationCenter;
    BHNotificationDelegate *delegate = center.delegate;
    CHECK(delegate != nil);
    __block int callbacks = 0;
    [delegate userNotificationCenter:center willPresentNotification:nil
      withCompletionHandler:^(UNNotificationPresentationOptions modes) {
        CHECK((modes & UNNotificationPresentationOptionBanner) && !(modes & UNNotificationPresentationOptionSound));
        callbacks++;
    }];
    for (NSString *action in @[@"dismiss", @"open"]) {
        TestResponse *response = [TestResponse new];
        response.actionIdentifier = action;
        [delegate userNotificationCenter:center didReceiveNotificationResponse:response
            withCompletionHandler:^{ callbacks++; }];
        drain();
        CHECK(opened == (int)[action isEqual:@"open"]);
    }
    CHECK(callbacks == 3);
}
static void checkSetup(void) {
    TestFrame *window = [TestFrame new];
    bh_frame((__bridge void *)window);
    CHECK([window.restored isEqual:@"BookmarkHubMain"] && [window.autosave isEqual:window.restored]);
    CHECK(bh_copy(NULL) == 0 && bh_copy("") == 0);
    CHECK(bh_copy("123456") == 1 && [lastCopy isEqual:@"123456"]);
    address = nil;
    CHECK(call(bh_browser, 0) == 0 && !address);
    found = YES;
    NSArray *ids = @[@"com.google.Chrome", @"com.microsoft.edgemac", @"com.citrolabs.ego.lite"];
    NSArray *pages = @[@"chrome://extensions/", @"edge://extensions/", @"ego://extensions/"];
    for (int i = 0; i < 3; i++) {
        CHECK(call(bh_browser, i) == 1);
        CHECK([target isEqual:ids[i]]);
        CHECK([address isEqual:pages[i]]);
    }
    failed = YES;
    CHECK(call(bh_browser, 2) == -1);
}
int main(void) {
    @autoreleasepool {
        fixtureError = [NSError errorWithDomain:@"fixture" code:1 userInfo:nil];
        CHECK(bh_dock_preference(-1) == 1);
        CHECK(bh_dock_preference(0) == 0 && dockHidden);
        CHECK(bh_dock_preference(-1) == 0 && !optedIn);
        CHECK(bh_dock_preference(1) == 1 && !dockHidden);
        checkLogin();
        checkNotifications();
        checkSetup();
        printf("{\"assertions\":%d,\"callbacks\":%llu,\"simulatedServices\":true}\n",
               checks, (unsigned long long)ticket);
    }
    return 0;
}
