import 'dart:async';

import 'package:bloc/bloc.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_branch_sdk/flutter_branch_sdk.dart';
import 'package:flutter_dotenv/flutter_dotenv.dart';
import 'package:home_widget/home_widget.dart';
import 'package:logger/logger.dart';
import 'package:onesignal_flutter/onesignal_flutter.dart';
import 'package:sentry_flutter/sentry_flutter.dart';
import 'package:wordstock/repositories/rc_repository.dart';
import 'package:wordstock/repositories/supabase_repository.dart';
import 'package:wordstock/services/facebook_service.dart';
import 'package:wordstock/services/posthog_service.dart';

// Create a logger instance
final logger = Logger(
  level: Level.debug,
);

class AppBlocObserver extends BlocObserver {
  const AppBlocObserver();

  @override
  void onCreate(BlocBase<dynamic> bloc) {
    super.onCreate(bloc);
    logger.d('onCreate -- ${bloc.runtimeType}');
  }

  @override
  void onChange(BlocBase<dynamic> bloc, Change<dynamic> change) {
    super.onChange(bloc, change);
    logger.d('${bloc.runtimeType} -- $change');
  }

  @override
  void onError(BlocBase<dynamic> bloc, Object error, StackTrace stackTrace) {
    logger.e(
      '${bloc.runtimeType} -- $error',
      error: error,
      stackTrace: stackTrace,
    );
    super.onError(bloc, error, stackTrace);
  }

  @override
  void onClose(BlocBase<dynamic> bloc) {
    super.onClose(bloc);
    logger.d('onClose -- ${bloc.runtimeType}');
  }
}

Future<void> bootstrap(FutureOr<Widget> Function() builder) async {
  FlutterError.onError = (details) {
    logger.e(
      'Flutter Error',
      error: details.exception,
      stackTrace: details.stack,
    );
  };

  Bloc.observer = const AppBlocObserver();

  // Add cross-flavor configuration here
  WidgetsFlutterBinding.ensureInitialized();

  // Initialize home widget with app group ID
  // This allows the widget to share data with the main app
  try {
    await HomeWidget.setAppGroupId('group.app.clickwiseapps.wordstock.shared');
    logger.i('Home widget app group configured successfully');
  } catch (e, stackTrace) {
    logger.e(
      'Failed to initialize home widget',
      error: e,
      stackTrace: stackTrace,
    );
    // Continue app initialization even if widget setup fails
  }

  await FlutterBranchSdk.init(
    enableLogging: kDebugMode,
    branchAttributionLevel: BranchAttributionLevel.REDUCED,
  );

  await dotenv.load();
  logger.i('Loaded environment variables');

  await RcRepository().initPlatformState();

  // OneSignal.login is called during anonymous sign-in. On Android, the
  // pinned 5.3.0 SDK fails login if initialize has not run yet, and that
  // failure also skips Purchases.logIn. Init OneSignal first so a fresh
  // launch can link notification and RevenueCat identities.
  if (kDebugMode) {
    await OneSignal.Debug.setLogLevel(OSLogLevel.verbose);
  }
  OneSignal.initialize(dotenv.env['ONESIGNAL_APP_ID']!);

  // Initialize Supabase and sign in anonymously
  try {
    await SupabaseRepository.instance.initialize();
  } catch (e, stackTrace) {
    logger.e(
      'Failed to initialize Supabase or sign in',
      error: e,
      stackTrace: stackTrace,
    );
  }

  // Initialize PostHog analytics
  try {
    await PosthogService.instance.initialize();
  } catch (e, stackTrace) {
    logger.e(
      'Failed to initialize PostHog',
      error: e,
      stackTrace: stackTrace,
    );
  }

  // Initialize Facebook App Events
  try {
    await FacebookService.instance.initialize();
    await FacebookService.instance.logAppInit();
  } catch (e, stackTrace) {
    logger.e(
      'Failed to initialize Facebook Service',
      error: e,
      stackTrace: stackTrace,
    );
  }

  await SentryFlutter.init(
    (options) {
      options
        ..dsn = kDebugMode ? '' : dotenv.env['SENTRY_DSN']
        ..experimental.replay.sessionSampleRate = 0.0
        ..experimental.replay.onErrorSampleRate = 0.0
        ..sendDefaultPii = true;
    },
    appRunner: () async {
      return runApp(
        SentryWidget(
          child: await builder(),
        ),
      );
    },
  );

  logger.i('App started successfully');
}
