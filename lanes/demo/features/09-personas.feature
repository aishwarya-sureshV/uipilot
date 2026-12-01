Feature: One isolated browser context per persona

  Scenario: Two personas are logged in side by side without sharing storage
    When I switch to persona "viewer"
    And I open the portal
    Then I see the welcome message for "viewer"
    When I switch to persona "admin"
    And I open the portal
    Then I see the welcome message for "admin"
    And personas "admin" and "viewer" use different browser contexts
